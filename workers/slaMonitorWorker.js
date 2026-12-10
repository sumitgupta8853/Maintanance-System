import amqplib from 'amqplib';
import Ticket from '../Models/Ticket.js';
import { publish } from '../middlewares/publisher.js';
import { logger } from '../utils/logger.js';
import { notifyTicketEvent } from '../utils/pushNotification.js';

const QUEUE = 'sla_breach_queue';
const POLL_INTERVAL_MS = 60 * 1000;
const RECONNECT_DELAY_MS = 5000;
const CLOSED_STATUSES = ['resolved', 'closed'];
const RABBITMQ_URL = process.env.RABBITMQ_URL || 'amqp://guest:guest@localhost:5672';

let connection = null;
let channel = null;
let intervalHandle = null;
let restartTimer = null;
let cycleRunning = false;
let stopping = false;

/**
 * Start the SLA monitor background worker.
 * Every 60s, finds tickets whose SLA deadline has passed, marks them urgent,
 * publishes ticket:sla_breach, and notifies the technical manager.
 * Detection only runs while RabbitMQ is connected, so a breach is never
 * marked without its event being sent.
 */
export const startSlaMonitorWorker = async () => {
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  stopping = false;

  try {
    const conn = await amqplib.connect(RABBITMQ_URL);
    const ch = await conn.createChannel();

    await ch.assertQueue(QUEUE, {
      durable: true,
      maxLength: 200,
      deadLetterExchange: 'ticket_dlx'
    });
    await ch.prefetch(50);

    connection = conn;
    channel = ch;

    conn.on('error', (err) => {
      logger.error({ err }, 'SLA worker RabbitMQ connection error');
    });

    conn.on('close', () => {
      // Ignore close events from connections we've already replaced or stopped
      if (connection !== conn) return;
      connection = null;
      channel = null;
      if (!stopping) {
        logger.warn('SLA worker RabbitMQ connection closed, reconnecting');
        scheduleRestart();
      }
    });

    logger.info('🕒 SLA monitor worker started (polling every 60s)');

    // Create the interval once, even across reconnects
    if (!intervalHandle) {
      intervalHandle = setInterval(runCycle, POLL_INTERVAL_MS);
    }

    runCycle();
  } catch (err) {
    logger.error({ err }, 'Failed to start SLA monitor worker');
    scheduleRestart();
  }
};

function scheduleRestart() {
  if (stopping || restartTimer) return;
  restartTimer = setTimeout(() => {
    restartTimer = null;
    startSlaMonitorWorker();
  }, RECONNECT_DELAY_MS);
}

/** Runs one detection cycle at a time, and only while RabbitMQ is connected. */
async function runCycle() {
  if (!channel || cycleRunning) return;
  cycleRunning = true;
  try {
    await detectAndProcessBreaches();
  } catch (err) {
    logger.error({ err }, 'SLA breach detection cycle failed');
  } finally {
    cycleRunning = false;
  }
}

async function detectAndProcessBreaches() {
  const now = new Date();

  const candidates = await Ticket.find({
    slaDeadline: { $ne: null, $lte: now },
    slaBreached: false,
    status: { $nin: CLOSED_STATUSES }
  }).lean();

  for (const ticket of candidates) {
    // Stop early if shutting down or disconnected. Remaining tickets are picked up next cycle.
    if (stopping || !channel) break;

    try {
      // Conditional update: skips tickets that another instance already marked,
      // or that were extended after the candidate query ran
      const marked = await Ticket.findOneAndUpdate(
        {
          _id: ticket._id,
          slaBreached: false,
          slaDeadline: { $ne: null, $lte: now },
          status: { $nin: CLOSED_STATUSES }
        },
        {
          $set: {
            slaBreached: true,
            preBreachPriority: ticket.priority ?? null,
            priority: 'urgent',
            updatedAt: new Date()
          }
        },
        { new: true }
      );

      if (!marked) continue;

      logger.info(
        {
          ticketId: ticket._id,
          ticketNumber: ticket.ticketNumber,
          slaDeadline: ticket.slaDeadline,
          slaDuration: ticket.slaDuration
        },
        '🚨 SLA breach detected, ticket marked urgent'
      );

      try {
        await publish('ticket:sla_breach', {
          ticketId: ticket._id,
          ticketNumber: ticket.ticketNumber,
          priority: 'urgent',
          slaDeadline: ticket.slaDeadline,
          slaDuration: ticket.slaDuration,
          departmentId: ticket.departmentId,
          assignedTo: ticket.assignedTo,
          timestamp: new Date()
        });
      } catch (publishErr) {
        // Undo the breach so the next cycle retries, instead of losing the event
        await Ticket.updateOne(
          { _id: ticket._id, slaBreached: true },
          { $set: { slaBreached: false, priority: ticket.priority, preBreachPriority: null } }
        );
        throw publishErr;
      }

      // Notify the technical manager. A notification failure must not undo the breach.
      try {
        await notifyTicketEvent(marked, 'ticket_sla_breach', null, {
          ticketNumber: marked.ticketNumber,
          slaDeadline: marked.slaDeadline,
          slaDuration: marked.slaDuration
        });
      } catch (notifyErr) {
        logger.error({ err: notifyErr, ticketId: marked._id }, 'Failed to send SLA breach notification');
      }
    } catch (err) {
      logger.error({ err, ticketId: ticket._id }, 'Failed to process SLA breach for ticket');
    }
  }
}

/** Stop the worker: halt polling, cancel reconnects, close RabbitMQ. */
export const stop = async () => {
  stopping = true;

  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }

  // Clear references first so the 'close' handler doesn't try to reconnect
  const ch = channel;
  const conn = connection;
  channel = null;
  connection = null;

  try {
    if (ch) await ch.close();
  } catch (err) {
    logger.error({ err }, 'Error closing SLA worker channel');
  }
  try {
    if (conn) await conn.close();
  } catch (err) {
    logger.error({ err }, 'Error closing SLA worker connection');
  }
};