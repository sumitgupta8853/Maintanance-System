import mongoose from 'mongoose';

const slaExtensionRequestSchema = new mongoose.Schema(
  {
    ticket: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Ticket',
      required: true,
      index: true
    },
    requestedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    requestedHours: {
      type: Number,
      required: true,
      min: 1
    },
    reason: {
      type: String,
      required: true,
      trim: true
    },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected'],
      default: 'pending',
      index: true
    },
    requestedAt: {
      type: Date,
      default: Date.now
    },
    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    reviewedAt: {
      type: Date,
      default: null
    },
    reviewNotes: {
      type: String,
      trim: true,
      default: null
    }
  },
  { timestamps: true }
);

// Only one pending request per ticket at a time. Enforced by the database,
// so concurrent requests can't both succeed.
slaExtensionRequestSchema.index(
  { ticket: 1, status: 1 },
  { unique: true, partialFilterExpression: { status: 'pending' } }
);

const SLAExtensionRequest = mongoose.model('SLAExtensionRequest', slaExtensionRequestSchema);

export default SLAExtensionRequest;