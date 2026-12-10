import mongoose from 'mongoose';
import Ticket from '../Models/Ticket.js';
import TicketHistory from '../Models/TicketHistory.js';
import TicketComment from '../Models/TicketComment.js';
import User from '../Models/User.js';
import Department from '../Models/Department.js';
import SLAExtensionRequest from '../Models/SLAExtensionRequest.js';
import SLAExtensionHistory from '../Models/SLAExtensionHistory.js';
import { ticketAccessFilter, ticketInScope, canViewNearbyAutoTicket, canViewInternalNotes } from '../utils/ticketAccess.js';
import { auditLog } from '../utils/audit.js';
import { logger } from '../utils/logger.js';
import { notifyTicketEvent } from '../utils/pushNotification.js';
import { publish } from '../middlewares/publisher.js';

const MAX_SLA_DURATION_HOURS = 72;
const MAX_EXTENSION_HOURS = 72;
const CLOSED_STATUSES = ['resolved', 'closed'];
const HOUR_MS = 60 * 60 * 1000;

// Admin ('*') and any role with 'ticket:all_departments' can act on tickets in every department.
const hasAllAccess = (user) => {
  const perms = user.role?.permissions || [];
  return perms.includes('*') || perms.includes('ticket:all_departments');
};

// SLA fields that only the assigned engineer, technical managers and admins may see
const SLA_FIELDS = [
  'slaDuration', 'slaDeadline', 'slaStartedAt', 'slaBreached',
  'slaBreachNotified', 'slaExtensionCount', 'preBreachPriority'
];

const canSeeSLA = (user, ticket) => {
  if (hasAllAccess(user)) return true;
  if (user.role?.name === 'technical_manager') return true;
  const assigneeId = ticket.assignedTo?._id ?? ticket.assignedTo;
  return !!assigneeId && assigneeId.toString() === user._id.toString();
};

const redactSLA = (ticket, user) => {
  if (canSeeSLA(user, ticket)) return ticket;
  const copy = { ...ticket };
  for (const field of SLA_FIELDS) delete copy[field];
  return copy;
};

// ?type=auto   -> only tickets created by the charger health job (ticket number starts with AUTO-)
// ?type=normal -> only tickets created by people (everything else)
// no type / type=all -> all tickets
const applyTicketType = (filter, type) => {
  const t = String(type || '').toLowerCase();
  // tickets saved before the type field existed are recognised by the AUTO- ticket number
  if (t === 'auto') filter.$and = [...(filter.$and || []), { $or: [{ type: 'auto' }, { ticketNumber: { $regex: '^AUTO-' } }] }];
  else if (t === 'normal') filter.$and = [...(filter.$and || []), { type: { $ne: 'auto' }, ticketNumber: { $not: /^AUTO-/ } }];
  return filter;
};

// ?recovered=true  -> only tickets whose charger is healthy again (the job left its recovery note)
// ?recovered=false -> only tickets still waiting for the charger to recover
const applyRecovered = (filter, recovered) => {
  const r = String(recovered || '').toLowerCase();
  if (r === 'true') filter.recoveredAt = { $ne: null };
  else if (r === 'false') filter.recoveredAt = null;
  return filter;
};

// dateFrom/dateTo filter helpers
export const applyDateRange = (filter, dateFrom, dateTo) => {
  const from = String(dateFrom || '').trim();
  const to = String(dateTo || '').trim();
  if (!from && !to) return filter;
  if (from) {
    const d = new Date(from);
    if (!Number.isNaN(d.getTime())) {
      if (d.toISOString().slice(0, 10) === from) d.setHours(0, 0, 0, 0);
      filter.$and = [...(filter.$and || []), { createdAt: { $gte: d } }];
    }
  }
  if (to) {
    const d = new Date(to);
    if (!Number.isNaN(d.getTime())) {
      if (d.toISOString().slice(0, 10) === to) d.setHours(23, 59, 59, 999);
      filter.$and = [...(filter.$and || []), { createdAt: { $lte: d } }];
    }
  }
  return filter;
};

const withType = (ticket) => {
  if (!ticket) return ticket;
  const obj = typeof ticket.toObject === 'function' ? ticket.toObject() : { ...ticket };
  obj.type = (obj.type === 'auto' || String(obj.ticketNumber || '').startsWith('AUTO-')) ? 'auto' : 'normal';
  return obj;
};

const TEAM_MEMBER_ALLOWED_TRANSITIONS = {
  open: ['assigned', 'in_progress', 'partially_resolved', 'waiting_for_parts', 'on_hold'],
  assigned: ['in_progress', 'partially_resolved', 'waiting_for_parts', 'on_hold'],
  in_progress: ['resolved', 'in_progress', 'partially_resolved', 'waiting_for_parts', 'on_hold', 'open'],
  partially_resolved: ['in_progress', 'waiting_for_parts', 'on_hold', 'resolved'],
  waiting_for_parts: ['in_progress', 'on_hold', 'resolved'],
  on_hold: ['in_progress', 'waiting_for_parts', 'resolved'],
  resolved: ['closed'],
  closed: ['reopened'],
  reopened: ['in_progress', 'assigned']
};

const HISTORY_REF_FIELDS = {
  assignedTo: { model: User, displayField: 'name' },
  createdBy: { model: User, displayField: 'name' },
  assignedBy: { model: User, displayField: 'name' },
  departmentId: { model: Department, displayField: 'name' },
};

async function resolveHistoryValue(field, value) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return Promise.all(value.map((v) => resolveHistoryValue(field, v)));
  }
  if (!mongoose.Types.ObjectId.isValid(String(value))) return value;
  const ref = HISTORY_REF_FIELDS[field];
  if (!ref) return value;
  try {
    const doc = await ref.model.findById(value).lean();
    if (doc && doc[ref.displayField] != null) return String(doc[ref.displayField]);
  } catch (err) {
    logger.warn('History value resolution failed for field ' + field + ': ' + err.message);
  }
  return value;
}

async function recordFieldChange(ticketId, field, oldValue, newValue, changedBy, note) {
  try {
    const resolvedOld = await resolveHistoryValue(field, oldValue);
    const resolvedNew = await resolveHistoryValue(field, newValue);
    await TicketHistory.create({ ticketId, type: 'field', field, oldValue: resolvedOld, newValue: resolvedNew, note, changedBy });
  } catch (err) {
    logger.error({ err }, 'Ticket history field write failed');
  }
}

async function recordStatusChange(ticketId, oldStatus, newStatus, changedBy, note) {
  try {
    await TicketHistory.create({ ticketId, type: 'status', field: 'status', oldValue: oldStatus, newValue: newStatus, note, changedBy });
  } catch (err) {
    logger.error({ err }, 'Ticket history status write failed');
  }
}

async function checkAndEscalateTicket(ticket) {
  try {
    if (!ticket) return ticket;
    if (ticket.status !== 'open') return ticket;
    if (ticket.escalatedAt) return ticket;
    if (ticket.recoveredAt) return ticket; // charger already recovered, don't escalate
    const ageInHours = (Date.now() - new Date(ticket.createdAt).getTime()) / (1000 * 60 * 60);
    const threshold = ticket.escalationHours || 24;
    if (ageInHours > threshold) {
      ticket.priority = 'urgent';
      ticket.escalatedAt = new Date();
      ticket.updatedAt = new Date();
      await ticket.save();
    }
  } catch (err) {
    logger.error({ err }, 'Escalation check failed');
  }
  return ticket;
}

export const getAllTickets = async (req, res, next) => {
  try {
    const user = req.user;
    const { status, priority, departmentId, search, type, recovered, dateFrom, dateTo, cursor, limit = 10 } = req.query;
    const filter = ticketAccessFilter(user);
    if (status) filter.status = status;
    if (priority) filter.priority = priority;
    if (departmentId) filter.departmentId = departmentId;
    applyTicketType(filter, type);
    applyRecovered(filter, recovered);
    applyDateRange(filter, dateFrom, dateTo);
    if (search) {
      filter.$and = [...(filter.$and || []), { $or: [{ subject: { $regex: search, $options: 'i' } }, { ticketNumber: { $regex: search, $options: 'i' } }, { customerName: { $regex: search, $options: 'i' } }] }];
    }
    // Cursor-based pagination: cursor is the _id of the last ticket from the previous page
    let query = Ticket.find(filter).populate('createdBy', 'name email').populate('assignedTo', 'name email').populate('assignedBy', 'name email').populate('departmentId', 'name').sort({ createdAt: -1 });
    if (cursor) {
      query = query.where('_id').lt(cursor);
    }
    const tickets = await query.limit(parseInt(limit));
    const escalatedTickets = [];
    for (const ticket of tickets) {
      escalatedTickets.push(await checkAndEscalateTicket(ticket));
    }
    const total = await Ticket.countDocuments(filter);
    let nextCursor;
    if (tickets.length >= parseInt(limit)) {
      nextCursor = tickets[tickets.length - 1]._id;
    }
    return res.json({ tickets: escalatedTickets.map((t) => redactSLA(withType(t), user)), total, nextCursor });
  } catch (err) { next(err); }
};

export const getDepartmentTickets = async (req, res, next) => {
  try {
    const user = req.user;
    const { status, priority, type, recovered, dateFrom, dateTo, cursor, limit = 10 } = req.query;
    const allAccess = hasAllAccess(user);
    if (!allAccess && !user.departmentId) return res.status(403).json({ message: 'Manager has no department assigned' });
    const deptFilter = allAccess
      ? (req.query.departmentId ? { departmentId: req.query.departmentId } : {})
      : { departmentId: user.departmentId };
    const filter = { ...deptFilter, ...(status ? { status } : {}), ...(priority ? { priority } : {}) };
    applyTicketType(filter, type);
    applyRecovered(filter, recovered);
    applyDateRange(filter, dateFrom, dateTo);
    let query = Ticket.find(filter).populate('createdBy', 'name email').populate('assignedTo', 'name email').populate('assignedBy', 'name email').populate('departmentId', 'name').sort({ createdAt: -1 });
    if (cursor) {
      query = query.where('_id').lt(cursor);
    }
    const tickets = await query.limit(parseInt(limit));
    const escalatedTickets = [];
    for (const ticket of tickets) {
      escalatedTickets.push(await checkAndEscalateTicket(ticket));
    }
    const total = await Ticket.countDocuments(filter);
    let nextCursor;
    if (tickets.length >= parseInt(limit)) {
      nextCursor = tickets[tickets.length - 1]._id;
    }
    return res.json({ tickets: escalatedTickets.map((t) => redactSLA(withType(t), user)), total, nextCursor });
  } catch (err) { next(err); }
};

export const getDepartmentTicket = async (req, res, next) => {
  try {
    const user = req.user;
    const allAccess = hasAllAccess(user);
    if (!allAccess && !user.departmentId) return res.status(403).json({ message: 'Manager has no department assigned' });
    const ticket = await Ticket.findOne({ _id: req.params.id, ...(allAccess ? {} : { departmentId: user.departmentId }) }).populate('createdBy', 'name email').populate('assignedTo', 'name email').populate('assignedBy', 'name email').populate('departmentId', 'name');
    if (!ticket) return res.status(404).json({ message: 'Ticket not found or out of scope' });
    const escalated = await checkAndEscalateTicket(ticket);
    return res.json(redactSLA(withType(escalated), user));
  } catch (err) { next(err); }
};

export const assignTicket = async (req, res, next) => {
  try {
    const user = req.user;
    const { assignedTo } = req.body;
    if (!assignedTo) return res.status(400).json({ message: 'assignedTo is required' });

    const permissions = user.role?.permissions || [];
    const allAccess = hasAllAccess(user);
    if (!permissions.includes('*') && !permissions.includes('ticket:assign')) {
      return res.status(403).json({ message: 'You do not have permission to assign tickets' });
    }
    if (!allAccess && !user.departmentId) return res.status(403).json({ message: 'Manager has no department assigned' });

    // Validate the SLA duration before changing anything
    const slaDuration = req.body.slaDuration;
    if (slaDuration !== undefined) {
      const duration = Number(slaDuration);
      if (!Number.isInteger(duration) || duration < 1 || duration > MAX_SLA_DURATION_HOURS) {
        return res.status(400).json({ message: `slaDuration must be a whole number from 1 to ${MAX_SLA_DURATION_HOURS}` });
      }
    }

    const ticket = await Ticket.findOne({ _id: req.params.id, ...(allAccess ? {} : { departmentId: user.departmentId }) });
    if (!ticket) return res.status(404).json({ message: 'Ticket not found or out of scope' });
    if (ticket.status === 'resolved' || ticket.status === 'closed') return res.status(400).json({ message: `Cannot assign a ticket that is ${ticket.status}` });

    const assignee = await User.findById(assignedTo).populate('role');
    if (!assignee) return res.status(400).json({ message: 'Assignee not found' });
    if (allAccess) {
      // all-department users may assign to any service engineer or technical manager, in any department
      const assigneeRole = assignee.role?.name;
      if (!['service_engineer', 'technical_manager'].includes(assigneeRole)) return res.status(400).json({ message: 'Assignee must be a service_engineer or technical_manager' });
    } else if (!assignee.departmentId || assignee.departmentId.toString() !== ticket.departmentId.toString()) {
      return res.status(403).json({ message: 'Assignee must be in the same department' });
    }

    const oldStatus = ticket.status;
    const oldAssignedTo = ticket.assignedTo;
    const reassigned = !!oldAssignedTo && oldAssignedTo.toString() !== assignedTo.toString();

    // Reassigning: pending extension requests belong to the previous engineer, so close them
    if (reassigned) {
      await SLAExtensionRequest.updateMany(
        { ticket: ticket._id, status: 'pending' },
        { $set: { status: 'rejected', reviewedAt: new Date(), reviewNotes: 'Auto-rejected: ticket was reassigned' } }
      );
    }

    ticket.assignedTo = assignedTo;
    ticket.assignedBy = user._id;
    ticket.status = 'assigned';
    ticket.updatedAt = new Date();

    if (slaDuration !== undefined) {
      ticket.slaDuration = Number(slaDuration);
      ticket.slaStartedAt = new Date();
      ticket.slaDeadline = new Date(Date.now() + Number(slaDuration) * HOUR_MS);
      ticket.slaBreached = false;
      ticket.slaBreachNotified = false;
    }

    await ticket.save();
    await recordStatusChange(ticket._id, oldStatus, 'assigned', user._id, 'Ticket assigned by manager');
    if (reassigned) await recordFieldChange(ticket._id, 'assignedTo', oldAssignedTo, assignedTo, user._id, 'Assignee changed');
    await auditLog({ actor: user._id, action: 'ticket:assign', target: ticket, targetType: 'Ticket', targetId: ticket._id, outcome: 'success', details: { ticketNumber: ticket.ticketNumber, assignedTo, oldStatus, slaDuration: ticket.slaDuration, slaDeadline: ticket.slaDeadline }, req });
    await notifyTicketEvent(ticket, 'ticket_assigned', user._id);
    return res.json(redactSLA(withType(ticket), user));
  } catch (err) { next(err); }
};

export const getTeamTickets = async (req, res, next) => {
  try {
    const user = req.user;
    const { status, type, recovered, page = 1, limit = 10 } = req.query;
    const filter = { assignedTo: user._id, ...(status ? { status } : {}) };
    applyTicketType(filter, type);
    applyRecovered(filter, recovered);
    const skip = (parseInt(page) - 1) * parseInt(limit);
    const tickets = await Ticket.find(filter).populate('createdBy', 'name email').populate('assignedTo', 'name email').populate('assignedBy', 'name email').populate('departmentId', 'name').sort({ createdAt: -1 }).skip(skip).limit(parseInt(limit));
    const escalatedTickets = [];
    for (const ticket of tickets) {
      escalatedTickets.push(await checkAndEscalateTicket(ticket));
    }
    const total = await Ticket.countDocuments(filter);
    return res.json({ tickets: escalatedTickets.map((t) => redactSLA(withType(t), user)), total, page: parseInt(page), limit: parseInt(limit) });
  } catch (err) { next(err); }
};

export const updateStatus = async (req, res, next) => {
  try {
    const user = req.user;
    const { status, comment, faultDescription, resolutionType, partsRequired, thirdPartyIssue, thirdPartyIssueDescription } = req.body;
    if (!status) return res.status(400).json({ message: 'status is required' });

    // Require faultDescription for specific statuses
    const requiresFaultDescription = ['partially_resolved', 'waiting_for_parts', 'on_hold'].includes(status);
    if (requiresFaultDescription && !faultDescription) {
      return res.status(400).json({ message: `faultDescription is required when setting status to ${status}` });
    }

    const roleName = user.role?.name;
    let ticketFilter;
    if (hasAllAccess(user)) {
      ticketFilter = { _id: req.params.id };
    } else if (roleName === 'technical_manager') {
      // Technical manager can update any ticket in their own department
      ticketFilter = { _id: req.params.id, departmentId: user.departmentId };
    } else {
      ticketFilter = { _id: req.params.id, assignedTo: user._id };
    }
    const ticket = await Ticket.findOne(ticketFilter);
    if (!ticket) return res.status(404).json({ message: 'Ticket not found or out of scope' });

    const oldStatus = ticket.status;
    const allowed = TEAM_MEMBER_ALLOWED_TRANSITIONS[oldStatus];
    if (!allowed || !allowed.includes(status)) return res.status(400).json({ message: `Invalid transition from ${oldStatus} to ${status}` });
    if (status === 'closed') return res.status(400).json({ message: 'Use close endpoint to close a ticket' });

    ticket.status = status;
    ticket.updatedAt = new Date();

    if (faultDescription !== undefined) ticket.faultDescription = faultDescription.trim();
    if (resolutionType !== undefined) ticket.resolutionType = resolutionType;
    if (partsRequired !== undefined) ticket.partsRequired = partsRequired;
    if (thirdPartyIssue !== undefined) {
      ticket.thirdPartyIssue = Array.isArray(thirdPartyIssue) ? thirdPartyIssue : [thirdPartyIssue];
    }
    if (thirdPartyIssueDescription !== undefined) {
      ticket.thirdPartyIssueDescription = thirdPartyIssueDescription.trim();
    }
    await ticket.save();

    const noteParts = [comment || `Status changed to ${status}`];
    if (faultDescription) noteParts.push(`Fault: ${faultDescription}`);
    if (partsRequired) noteParts.push(`Parts needed: ${partsRequired.partName} x${partsRequired.quantity}`);
    if (resolutionType) noteParts.push(`Resolution: ${resolutionType}`);
    await recordStatusChange(ticket._id, oldStatus, status, user._id, noteParts.join('; '));

    await auditLog({
      actor: user._id,
      action: 'ticket:update_status',
      target: ticket,
      targetType: 'Ticket',
      targetId: ticket._id,
      outcome: 'success',
      details: {
        ticketNumber: ticket.ticketNumber,
        oldStatus,
        newStatus: status,
        comment,
        faultDescription,
        resolutionType,
        partsRequired
      },
      req
    });
    await notifyTicketEvent(ticket, 'ticket_status_updated', user._id);

    return res.json(redactSLA(withType(ticket), user));
  } catch (err) { next(err); }
};

export const createTicket = async (req, res, next) => {
  try {
    const user = req.user;
    const { subject, departmentId, description, priority, customerName, customerPhone, customerEmail, chargerOcppId, chargerId, chargerName, stationName, connectors, connectorName } = req.body;
    if (!subject) return res.status(400).json({ message: 'subject is required' });
    if (!departmentId) return res.status(400).json({ message: 'departmentId is required' });
    const dept = await Department.findById(departmentId);
    if (!dept) return res.status(400).json({ message: 'Invalid department ID' });

    let ticket;
    const maxRetries = 5;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const ticketNumber = `TKT-${Math.floor(100000 + Math.random() * 900000)}`;
      try {
        ticket = await Ticket.create({
          ticketNumber, subject, description, customerName, customerPhone, customerEmail, departmentId,
          chargerOcppId, chargerId, chargerName, stationName, connectors, connectorName,
          priority: priority || 'medium', status: 'open', createdBy: user._id
        });
        break;
      } catch (err) {
        if (err.code === 11000 && attempt < maxRetries - 1) continue; // duplicate key, retry
        throw err;
      }
    }

    await auditLog({ actor: user._id, action: 'ticket:create', target: ticket, targetType: 'Ticket', targetId: ticket._id, outcome: 'success', details: { ticketNumber: ticket.ticketNumber, subject, departmentId }, req });
    await notifyTicketEvent(ticket, 'ticket_created', user._id);

    await publish('ticket:created', {
      ticketId: ticket._id,
      ticketNumber: ticket.ticketNumber,
      subject: ticket.subject,
      priority: ticket.priority,
      departmentId: ticket.departmentId,
      type: ticket.type,
      createdBy: user._id,
      assignedTo: ticket.assignedTo,
      timestamp: new Date()
    });
    return res.status(201).json(withType(ticket));
  } catch (err) { next(err); }
};

export const getTicket = async (req, res, next) => {
  try {
    const user = req.user;
    const ticket = await Ticket.findById(req.params.id).populate('createdBy', 'name email').populate('assignedTo', 'name email').populate('assignedBy', 'name email').populate('departmentId', 'name');
    if (!ticket) return res.status(404).json({ message: 'Ticket not found' });
    if (!ticketInScope(user, ticket) && !canViewNearbyAutoTicket(user, ticket)) return res.status(404).json({ message: 'Ticket not found' });
    const escalated = await checkAndEscalateTicket(ticket);
    return res.json(redactSLA(withType(escalated), user));
  } catch (err) { next(err); }
};

export const editTicket = async (req, res, next) => {
  try {
    const user = req.user;
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket) return res.status(404).json({ message: 'Ticket not found' });
    if (!ticketInScope(user, ticket)) return res.status(404).json({ message: 'Ticket not found' });
    const permissions = user.role?.permissions || [];
    if (ticket.status === 'closed' && !permissions.includes('*')) return res.status(403).json({ message: 'Cannot edit a closed ticket' });

    // departmentId is intentionally not editable: moving a ticket bypasses department scoping
    const editableFields = ['subject', 'description', 'priority', 'chargerOcppId', 'chargerId', 'chargerName', 'stationName', 'connectors', 'connectorName', 'customerName', 'customerPhone', 'customerEmail', 'thirdPartyIssue', 'thirdPartyIssueDescription'];
    const changes = {};
    for (const field of editableFields) {
      if (req.body[field] !== undefined && req.body[field] !== ticket[field]) {
        changes[field] = { oldValue: ticket[field], newValue: req.body[field] };
        ticket[field] = req.body[field];
      }
    }
    if (Object.keys(changes).length === 0) return res.json(redactSLA(withType(ticket), user));
    ticket.updatedAt = new Date();
    await ticket.save();
    for (const [field, change] of Object.entries(changes)) {
      await recordFieldChange(ticket._id, field, change.oldValue, change.newValue, user._id, `Field ${field} updated`);
    }
    await auditLog({ actor: user._id, action: 'ticket:edit', target: ticket, targetType: 'Ticket', targetId: ticket._id, outcome: 'success', details: { ticketNumber: ticket.ticketNumber, changedFields: Object.keys(changes) }, req });
    return res.json(redactSLA(withType(ticket), user));
  } catch (err) { next(err); }
};

export const getTicketHistory = async (req, res, next) => {
  try {
    const user = req.user;
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket) return res.status(404).json({ message: 'Ticket not found' });
    if (!ticketInScope(user, ticket) && !canViewNearbyAutoTicket(user, ticket)) return res.status(404).json({ message: 'Ticket not found' });
    const history = await TicketHistory.find({ ticketId: req.params.id }).populate('changedBy', 'name email').sort({ createdAt: -1 });
    return res.json(history);
  } catch (err) { next(err); }
};

export const getTicketComments = async (req, res, next) => {
  try {
    const user = req.user;
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket) return res.status(404).json({ message: 'Ticket not found' });
    if (!ticketInScope(user, ticket) && !canViewNearbyAutoTicket(user, ticket)) return res.status(404).json({ message: 'Ticket not found' });
    const filter = { ticketId: req.params.id };
    if (!canViewInternalNotes(user)) filter.isInternalNote = { $ne: true };
    const comments = await TicketComment.find(filter).populate('author', 'name email').sort({ createdAt: 1 });
    return res.json(comments);
  } catch (err) { next(err); }
};

export const addTicketComment = async (req, res, next) => {
  try {
    const user = req.user;
    const { comment, isInternalNote } = req.body;
    if (!comment || comment.trim() === '') return res.status(400).json({ message: 'comment must be non-empty' });
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket) return res.status(404).json({ message: 'Ticket not found' });
    if (!ticketInScope(user, ticket)) return res.status(404).json({ message: 'Ticket not found' });
    if (isInternalNote === true && !canViewInternalNotes(user)) return res.status(403).json({ message: 'Forbidden: you cannot add internal notes' });
    const newComment = await TicketComment.create({ ticketId: req.params.id, author: user._id, comment: comment.trim(), isInternalNote: isInternalNote === true });
    await newComment.populate('author', 'name email');
    await auditLog({ actor: user._id, action: 'ticket:comment', target: ticket, targetType: 'Ticket', targetId: ticket._id, outcome: 'success', details: { ticketNumber: ticket.ticketNumber, isInternalNote: newComment.isInternalNote }, req });
    await notifyTicketEvent(ticket, newComment.isInternalNote ? 'ticket_internal_note' : 'ticket_commented', user._id);

    await publish('ticket:commented', {
      ticketId: ticket._id,
      commentId: newComment._id,
      isInternalNote: newComment.isInternalNote,
      author: user._id,
      timestamp: new Date()
    });

    return res.status(201).json(newComment);
  } catch (err) { next(err); }
};

export const closeTicket = async (req, res, next) => {
  try {
    const user = req.user;
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket) return res.status(404).json({ message: 'Ticket not found' });
    const permissions = user.role?.permissions || [];
    const roleName = user.role?.name;
    if (permissions.includes('*')) {
      // admin can close from any status
    } else {
      if (ticket.status !== 'resolved') return res.status(400).json({ message: 'Ticket must be resolved before closing' });
      if (permissions.includes('ticket:all_departments')) {
        // all-department access: allowed (ticket is already resolved)
      } else if (roleName === 'technical_manager') {
        if (!ticketInScope(user, ticket)) return res.status(404).json({ message: 'Ticket not found' });
      } else if (roleName === 'service_engineer') {
        if (ticket.assignedTo?.toString() !== user._id.toString()) {
          return res.status(403).json({ message: 'You must be the assigned engineer to close this ticket' });
        }
      } else {
        return res.status(403).json({ message: 'Only technical_manager or assigned service_engineer can close this ticket' });
      }
    }
    ticket.status = 'closed';
    ticket.closedAt = new Date();
    ticket.updatedAt = new Date();
    await ticket.save();
    await recordStatusChange(ticket._id, 'resolved', 'closed', user._id, 'Ticket closed');
    await auditLog({ actor: user._id, action: 'ticket:close', target: ticket, targetType: 'Ticket', targetId: ticket._id, outcome: 'success', details: { ticketNumber: ticket.ticketNumber, closedAt: ticket.closedAt }, req });
    await notifyTicketEvent(ticket, 'ticket_closed', user._id);

    await publish('ticket:closed', {
      ticketId: ticket._id,
      closedAt: ticket.closedAt,
      closedBy: user._id,
      timestamp: new Date()
    });

    return res.json(redactSLA(withType(ticket), user));
  } catch (err) { next(err); }
};

/**
 * POST /api/support/tickets/:ticketId/request-extension
 * Assigned Service Engineer requests more SLA time.
 */
export const requestSLAExtension = async (req, res, next) => {
  try {
    const user = req.user;
    const { ticketId } = req.params;
    const { requestedHours, reason } = req.body;

    if (!mongoose.isValidObjectId(ticketId)) {
      return res.status(400).json({ message: 'Invalid ticketId' });
    }

    const hours = Number(requestedHours);
    if (!Number.isInteger(hours) || hours < 1 || hours > MAX_EXTENSION_HOURS) {
      return res.status(400).json({ message: `requestedHours must be a whole number from 1 to ${MAX_EXTENSION_HOURS}` });
    }

    if (typeof reason !== 'string' || !reason.trim()) {
      return res.status(400).json({ message: 'reason is required' });
    }

    const ticket = await Ticket.findById(ticketId);
    if (!ticket) return res.status(404).json({ message: 'Ticket not found' });

    if (!ticket.assignedTo || ticket.assignedTo.toString() !== user._id.toString()) {
      return res.status(403).json({ message: 'Only the assigned engineer can request an extension' });
    }

    if (CLOSED_STATUSES.includes(ticket.status)) {
      return res.status(409).json({ message: `Cannot request an extension on a ${ticket.status} ticket` });
    }

    if (!ticket.slaDeadline) {
      return res.status(409).json({ message: 'No SLA is set on this ticket, so there is nothing to extend' });
    }

    const duplicateMessage = 'A pending extension request already exists for this ticket';

    const existingPending = await SLAExtensionRequest.findOne({ ticket: ticketId, status: 'pending' });
    if (existingPending) {
      return res.status(409).json({ message: duplicateMessage });
    }

    let extensionRequest;
    try {
      extensionRequest = await SLAExtensionRequest.create({
        ticket: ticketId,
        requestedBy: user._id,
        requestedHours: hours,
        reason: reason.trim(),
        status: 'pending'
      });
    } catch (err) {
      // Unique index caught a concurrent request
      if (err.code === 11000) {
        return res.status(409).json({ message: duplicateMessage });
      }
      throw err;
    }

    await auditLog({
      actor: user._id,
      action: 'ticket:request_extension',
      target: ticket,
      targetType: 'Ticket',
      targetId: ticket._id,
      outcome: 'success',
      details: {
        ticketNumber: ticket.ticketNumber,
        requestedHours: hours,
        reason: extensionRequest.reason
      },
      req
    });

    await notifyTicketEvent(ticket, 'ticket_extension_requested', user._id, {
      extensionRequestId: extensionRequest._id,
      requestedHours: hours,
      reason: extensionRequest.reason
    });

    return res.status(201).json({
      message: 'Extension request submitted successfully',
      extensionRequest: {
        id: extensionRequest._id,
        ticketId: extensionRequest.ticket,
        requestedHours: extensionRequest.requestedHours,
        reason: extensionRequest.reason,
        status: extensionRequest.status,
        requestedAt: extensionRequest.requestedAt
      }
    });
  } catch (err) { next(err); }
};

/**
 * POST /api/support/tickets/:ticketId/review-extension
 * Technical Manager, CSM, or Admin approves or rejects an extension request.
 */
export const reviewSLAExtension = async (req, res, next) => {
  try {
    const user = req.user;
    const { ticketId } = req.params;
    const { extensionRequestId, decision, reviewNotes } = req.body;

    if (!mongoose.isValidObjectId(ticketId)) {
      return res.status(400).json({ message: 'Invalid ticketId' });
    }
    if (!extensionRequestId || !mongoose.isValidObjectId(extensionRequestId)) {
      return res.status(400).json({ message: 'Invalid extensionRequestId' });
    }
    if (!['approve', 'reject'].includes(decision)) {
      return res.status(400).json({ message: "decision must be 'approve' or 'reject'" });
    }
    if (reviewNotes !== undefined && reviewNotes !== null && typeof reviewNotes !== 'string') {
      return res.status(400).json({ message: 'reviewNotes must be a string' });
    }
    const notes = typeof reviewNotes === 'string' && reviewNotes.trim() ? reviewNotes.trim() : null;

    const permissions = user.role?.permissions || [];
    if (!permissions.includes('*') && !permissions.includes('ticket:assign')) {
      return res.status(403).json({ message: 'You do not have permission to review extension requests' });
    }

    const ticket = await Ticket.findById(ticketId);
    if (!ticket) return res.status(404).json({ message: 'Ticket not found' });

    const allAccess = hasAllAccess(user);
    if (!allAccess && ticket.departmentId && user.departmentId &&
      ticket.departmentId.toString() !== user.departmentId.toString()) {
      return res.status(403).json({ message: 'Ticket is not in your department' });
    }

    const extensionRequest = await SLAExtensionRequest.findById(extensionRequestId);
    if (!extensionRequest) return res.status(404).json({ message: 'Extension request not found' });
    if (extensionRequest.ticket.toString() !== ticketId) {
      return res.status(400).json({ message: 'Extension request does not belong to this ticket' });
    }
    if (extensionRequest.status !== 'pending') {
      return res.status(409).json({ message: `Extension request is already ${extensionRequest.status}` });
    }

    const now = new Date();
    const newStatus = decision === 'approve' ? 'approved' : 'rejected';
    const addedHours = extensionRequest.requestedHours;

    let reviewed = null;
    let updatedTicket = null;
    let previousDeadline = null;
    let newDeadline = null;

    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        // Reset on each attempt in case the transaction retries
        reviewed = null;
        updatedTicket = null;
        previousDeadline = null;
        newDeadline = null;

        // Claim the request atomically. If another reviewer already acted on it,
        // this returns null and nothing else is written.
        const claimed = await SLAExtensionRequest.findOneAndUpdate(
          { _id: extensionRequest._id, status: 'pending' },
          { $set: { status: newStatus, reviewedBy: user._id, reviewedAt: now, reviewNotes: notes } },
          { new: true, session }
        );
        if (!claimed) return;
        reviewed = claimed;

        if (decision === 'reject') return;

        // Approve: re-read the ticket inside the transaction so the deadline is current
        const fresh = await Ticket.findById(ticketId).session(session);
        if (!fresh) throw new Error('Ticket disappeared during review');

        previousDeadline = fresh.slaDeadline || null;

        // Extend from the later of the current deadline or now, so an extension
        // approved after a breach doesn't re-breach immediately
        const base = previousDeadline && previousDeadline > now ? previousDeadline : now;
        newDeadline = new Date(base.getTime() + addedHours * HOUR_MS);

        fresh.slaDeadline = newDeadline;
        fresh.slaExtensionCount = (fresh.slaExtensionCount || 0) + 1;

        // Restore the priority the breach overwrote
        if (fresh.slaBreached) {
          fresh.priority = fresh.preBreachPriority || fresh.priority;
          fresh.preBreachPriority = null;
        }
        fresh.slaBreached = false;
        fresh.slaBreachNotified = false;

        await fresh.save({ session });
        updatedTicket = fresh;

        await SLAExtensionHistory.create(
          [{
            ticket: ticketId,
            previousDeadline,
            newDeadline,
            addedHours,
            reason: extensionRequest.reason,
            approvedBy: user._id,
            approvedAt: now
          }],
          { session }
        );
      });
    } finally {
      await session.endSession();
    }

    if (!reviewed) {
      return res.status(409).json({ message: 'Extension request is no longer pending' });
    }

    if (decision === 'reject') {
      await auditLog({
        actor: user._id,
        action: 'ticket:reject_extension',
        target: ticket,
        targetType: 'Ticket',
        targetId: ticket._id,
        outcome: 'success',
        details: {
          ticketNumber: ticket.ticketNumber,
          extensionRequestId: reviewed._id,
          requestedHours: reviewed.requestedHours,
          reviewNotes: reviewed.reviewNotes
        },
        req
      });

      await notifyTicketEvent(ticket, 'ticket_extension_rejected', user._id, {
        extensionRequestId: reviewed._id,
        requestedHours: reviewed.requestedHours,
        reason: reviewed.reason,
        reviewNotes: reviewed.reviewNotes
      });

      return res.json({
        message: 'Extension request rejected',
        extensionRequest: {
          id: reviewed._id,
          status: reviewed.status,
          reviewedAt: reviewed.reviewedAt,
          reviewNotes: reviewed.reviewNotes
        }
      });
    }

    // approve
    await auditLog({
      actor: user._id,
      action: 'ticket:approve_extension',
      target: ticket,
      targetType: 'Ticket',
      targetId: ticket._id,
      outcome: 'success',
      details: {
        ticketNumber: ticket.ticketNumber,
        extensionRequestId: reviewed._id,
        previousDeadline,
        newDeadline,
        addedHours,
        reason: reviewed.reason,
        reviewNotes: reviewed.reviewNotes
      },
      req
    });

    await notifyTicketEvent(ticket, 'ticket_extension_approved', user._id, {
      extensionRequestId: reviewed._id,
      previousDeadline,
      newDeadline,
      addedHours,
      reason: reviewed.reason
    });

    return res.json({
      message: 'Extension request approved',
      extensionRequest: {
        id: reviewed._id,
        status: reviewed.status,
        reviewedAt: reviewed.reviewedAt,
        reviewNotes: reviewed.reviewNotes
      },
      ticket: {
        id: updatedTicket._id,
        ticketNumber: updatedTicket.ticketNumber,
        slaDeadline: updatedTicket.slaDeadline,
        slaExtensionCount: updatedTicket.slaExtensionCount
      }
    });
  } catch (err) { next(err); }
};


export const listSLAExtensionRequests = async (req, res, next) => {
  try {
    const user = req.user;
    const { ticketId } = req.params;

    if (!mongoose.isValidObjectId(ticketId)) {
      return res.status(400).json({ message: 'Invalid ticketId' });
    }

    const ticket = await Ticket.findById(ticketId);
    if (!ticket) return res.status(404).json({ message: 'Ticket not found' });

    if (!ticketInScope(user, ticket) && !canViewNearbyAutoTicket(user, ticket)) {
      return res.status(404).json({ message: 'Ticket not found' });
    }

    if (!canSeeSLA(user, ticket)) {
      return res.status(403).json({ message: 'Not allowed to view SLA extension requests for this ticket' });
    }

    const requests = await SLAExtensionRequest.find({ ticket: ticketId })
      .populate('requestedBy', 'name email')
      .populate('reviewedBy', 'name email')
      .sort({ requestedAt: -1 });

    return res.json(requests);
  } catch (err) { next(err); }
};