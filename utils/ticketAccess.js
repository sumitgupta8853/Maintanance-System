// Build the MongoDB filter per user based on role scope.
// admin ('*')           -> {} (sees all tickets)
// everyone else         -> $or of what their role allows
// export function ticketAccessFilter(user) {
//   if (!user) return { _id: null };

//   // admin holds * and bypasses both layers
//   const permissions = user.role?.permissions || [];
//   if (permissions.includes('*')) {
//     return {};
//   }

//   const roleName = user.role?.name;

//   const or = [];

//   // Everyone: tickets they created
//   or.push({ createdBy: user._id });

//   // Everyone: tickets assigned to them
//   or.push({ assignedTo: user._id });

//   // Manager's own department, or any role's department filter
//   if (user.departmentId) {
//     or.push({ departmentId: user.departmentId });
//   }

//   return { $or: or };
// }

// // Helper to check if a user can see a ticket given its departmentId/assignedTo/createdBy
// export function ticketInScope(user, ticket) {
//   const filter = ticketAccessFilter(user);
//   if (Object.keys(filter).length === 0) return true; // admin sees all

//   // Handle both raw ObjectId and populated document
//   const getId = (val) => (val && val._id ? val._id.toString() : val ? val.toString() : null);

//   if (getId(ticket.createdBy) === user._id.toString()) return true;
//   if (getId(ticket.assignedTo) === user._id.toString()) return true;
//   if (getId(ticket.departmentId) === user.departmentId?.toString()) return true;

//   return false;
// }


// Admin ('*') and roles with 'ticket:all_departments' can see/act on tickets in every department.
export function hasAllAccess(user) {
  const permissions = user?.role?.permissions || [];
  return permissions.includes('*') || permissions.includes('ticket:all_departments');
}

// Internal notes are only for admin ('*'), technical managers and customer support managers.
export function canViewInternalNotes(user) {
  const permissions = user?.role?.permissions || [];
  const roleName = user?.role?.name;
  return permissions.includes('*') || ['technical_manager', 'customer_support_manager'].includes(roleName);
}

export function ticketAccessFilter(user) {
  if (!user) return { _id: null };

  // admin ('*') and all-department roles bypass the scope filter
  if (hasAllAccess(user)) {
    return {};
  }

  const roleName = user.role?.name;

  // Service Engineer: only their own tickets (created or assigned) — no department-wide scope
  if (roleName === 'service_engineer') {
    const or = [];
    or.push({ createdBy: user._id });
    or.push({ assignedTo: user._id });
    return { $or: or };
  }

  const or = [];

  // Everyone: tickets they created
  or.push({ createdBy: user._id });

  // Everyone: tickets assigned to them
  or.push({ assignedTo: user._id });

  // Manager's own department, or any role's department filter
  if (user.departmentId) {
    or.push({ departmentId: user.departmentId });
  }

  return { $or: or };
}

// Helper to check if a user can see a ticket given its departmentId/assignedTo/createdBy
export function ticketInScope(user, ticket) {
  const filter = ticketAccessFilter(user);
  if (Object.keys(filter).length === 0) return true; // admin / all-department roles see all

  // Handle both raw ObjectId and populated document
  const getId = (val) => (val && val._id ? val._id.toString() : val ? val.toString() : null);

  if (getId(ticket.createdBy) === user._id.toString()) return true;
  if (getId(ticket.assignedTo) === user._id.toString()) return true;
  if (getId(ticket.departmentId) === user.departmentId?.toString()) return true;

  return false;
}

// Service Engineer can VIEW (read-only) full details of nearby auto tickets
// that are unassigned and not yet closed. This does NOT grant write access.
export function canViewNearbyAutoTicket(user, ticket) {
  if (!user || !ticket) return false;

  const roleName = user.role?.name;
  if (roleName !== 'service_engineer') return false;

  // Only auto-generated tickets
  if (ticket.type !== 'auto') return false;

  // Only unassigned tickets
  if (ticket.assignedTo) return false;

  // Only open/urgent tickets (not closed/resolved/reopened)
  const closedStatuses = ['resolved', 'closed', 'reopened'];
  if (closedStatuses.includes(ticket.status)) return false;

  return true;
}