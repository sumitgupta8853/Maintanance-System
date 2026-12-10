import mongoose from 'mongoose';

const ticketSchema = new mongoose.Schema(
  {
    ticketNumber: {
      type: String,
      unique: true,
      required: true
    },
    // "auto" = created by the charger health job, "normal" = created by a person
    type: {
      type: String,
      enum: ['auto', 'normal'],
      default: 'normal'
    },
    subject: {
      type: String,
      required: true,
      trim: true
    },
    description: {
      type: String,
      trim: true
    },
    customerName: {
      type: String,
      trim: true
    },
    customerPhone: {
      type: String,
      trim: true
    },
    customerEmail: {
      type: String,
      trim: true,
      lowercase: true
    },
    departmentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Department',
      required: true
    },
    chargerOcppId: {
      type: String,
      trim: true
    },
    chargerId: {
      type: String,
      trim: true
    },
    chargerName: {
      type: String,
      trim: true
    },
    stationName: {
      type: String,
      trim: true
    },
    connectors: {
      type: [String],
      default: []
    },
    connectorName: {
      type: String,
      trim: true
    },
    priority: {
      type: String,
      enum: ['low', 'medium', 'high', 'urgent'],
      default: 'medium'
    },
    status: {
      type: String,
      enum: ['open', 'urgent', 'assigned', 'in_progress', 'partially_resolved', 'waiting_for_parts', 'on_hold', 'resolved', 'closed', 'reopened'],
      default: 'open'
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    },
    assignedTo: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    },
    assignedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    },
    closedAt: {
      type: Date
    },
    faultDescription: {
      type: String,
      trim: true
    },
    selfAssigned: { type: Boolean, default: false },
    resolutionType: {
      type: String,
      enum: ['fully_repaired', 'partially_repaired', 'part_missing', 'spare_part_required', 'fault_not_identified', 'additional_fault_found', 'repair_blocked', 'no_fault_found'],
      default: null
    },
    partsRequired: {
      type: {
        partName: { type: String, trim: true },
        quantity: { type: Number, min: 1 }
      },
      default: null
    },
    thirdPartyIssue: {
      type: [
        {
          type: String,
          enum: ['transformer_issue', 'voltage_function_issue', 'transformer_phase_issue', 'branding', 'theft']
        }
      ],
      default: []
    },
    thirdPartyIssueDescription: {
      type: String,
      trim: true
    },
    escalationHours: {
      type: Number,
      default: 24
    },
    escalatedAt: {
      type: Date,
      default: null
    },
    // SLA duration selected at assignment (whole hours, 1 to 24)
    slaDuration: {
      type: Number,
      min: 1,
      max: 24,
      default: null
    },
    // Absolute SLA deadline timestamp
    slaDeadline: {
      type: Date,
      default: null
    },
    // When the SLA countdown started (at assignment)
    slaStartedAt: {
      type: Date,
      default: null
    },
    // Flag to prevent duplicate breach processing
    slaBreached: {
      type: Boolean,
      default: false
    },
    // Flag to prevent duplicate breach notifications
    slaBreachNotified: {
      type: Boolean,
      default: false
    },
    // Number of times the SLA has been extended
    slaExtensionCount: {
      type: Number,
      default: 0
    },

    priority: {
      type: String,
      enum: ['low', 'medium', 'high', 'urgent'],
      default: 'medium'
    },
    // Priority before the SLA breach set it to 'urgent'. Restored when an extension is approved.
    preBreachPriority: {
      type: String,
      enum: ['low', 'medium', 'high', 'urgent', null],
      default: null
    },
    // set by the charger health job when the charger is healthy again (ticket still open); cleared if it goes bad again
    recoveredAt: {
      type: Date,
      default: null
    },
    createdAt: {
      type: Date,
      default: Date.now
    },
    updatedAt: {
      type: Date,
      default: Date.now
    }
  },
  { timestamps: true }
);

// Recommended indexes
ticketSchema.index({ departmentId: 1, status: 1 });
ticketSchema.index({ assignedTo: 1, status: 1 });
ticketSchema.index({ createdBy: 1 });
ticketSchema.index({ createdAt: 1 });
ticketSchema.index({ slaBreached: 1, slaDeadline: 1, status: 1 });
// Additional indexes for common query patterns
ticketSchema.index({ priority: 1, status: 1 });
ticketSchema.index({ escalatedAt: 1 });
ticketSchema.index({ type: 1 });
// Additional indexes for common query patterns

const Ticket = mongoose.model('Ticket', ticketSchema);

export default Ticket;