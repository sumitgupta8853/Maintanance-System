import mongoose from 'mongoose';

const slaExtensionHistorySchema = new mongoose.Schema(
  {
    ticket: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Ticket',
      required: true,
      index: true
    },
    previousDeadline: {
      type: Date,
      default: null
    },
    newDeadline: {
      type: Date,
      required: true
    },
    addedHours: {
      type: Number,
      required: true,
      min: 1
    },
    reason: {
      type: String,
      required: true,
      trim: true
    },
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true

    },
    approvedAt: {
      type: Date,
      default: Date.now
    }
  },
  { timestamps: true }
);

slaExtensionHistorySchema.index({ ticket: 1, approvedAt: -1 });

const SLAExtensionHistory = mongoose.model('SLAExtensionHistory', slaExtensionHistorySchema);

export default SLAExtensionHistory;