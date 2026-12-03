export interface OperationsBookingEscrowForLink {
  posterUid: string;
  paymentStatus: string | null;
  status: string;
  refundedAt: Date | null;
  currency: string;
  amountInPaise: number;
  razorpayOrderId: string;
  razorpayPaymentId: string | null;
  refundedAmountInPaise: number;
  bookingOrderId: string | null;
  taskId: string;
  associatedTaskIds?: string[];
}

export interface OperationsBookingTransactionForLink {
  userId: string;
  taskId: string | null;
  razorpayOrderId: string;
  razorpayPaymentId: string | null;
  amount: number;
  status: string;
}

export function isReusableOperationsBookingTransaction(params: {
  transaction: OperationsBookingTransactionForLink;
  posterUid: string;
  amount?: number;
  orderId: string;
  paymentId: string;
  allowedTaskIds: string[];
}): boolean {
  const { transaction } = params;
  return (
    transaction.userId === params.posterUid &&
    (params.amount === undefined || transaction.amount === params.amount) &&
    transaction.razorpayOrderId === params.orderId &&
    transaction.razorpayPaymentId === params.paymentId &&
    transaction.status === 'captured' &&
    (!transaction.taskId || params.allowedTaskIds.includes(transaction.taskId))
  );
}

export function getOperationsBookingEscrowLinkError(params: {
  escrow: OperationsBookingEscrowForLink;
  posterUid: string;
  amountInPaise?: number;
  bookingOrderId: string;
  allowedTaskIds: string[];
}): string | null {
  const { escrow } = params;
  if (escrow.posterUid !== params.posterUid) {
    return 'Escrow customer does not match the booking customer';
  }
  if (
    escrow.paymentStatus !== 'captured' ||
    escrow.status !== 'held' ||
    escrow.refundedAt ||
    !escrow.razorpayPaymentId
  ) {
    return 'Escrow must have a captured Razorpay payment, be held, and not be refunded';
  }
  if (escrow.currency.toUpperCase() !== 'INR') {
    return 'Only INR escrows can be linked to this booking';
  }
  if (
    params.amountInPaise !== undefined &&
    escrow.amountInPaise !== params.amountInPaise
  ) {
    return 'Escrow amount does not match the booking total';
  }
  if (escrow.refundedAmountInPaise > 0) {
    return 'Refunded escrows cannot be linked to a booking';
  }
  if (escrow.bookingOrderId && escrow.bookingOrderId !== params.bookingOrderId) {
    return 'Escrow is already linked to another booking';
  }
  const pendingTaskId = `booknow-pending-${params.bookingOrderId}`;
  if (escrow.taskId !== pendingTaskId && !params.allowedTaskIds.includes(escrow.taskId)) {
    return 'Escrow is already linked to another task or booking';
  }
  return null;
}

export function isReusableOperationsBookingEscrow(params: {
  escrow: OperationsBookingEscrowForLink;
  posterUid: string;
  amountInPaise?: number;
  bookingOrderId: string;
  allowedTaskIds: string[];
  orderId: string;
  paymentId: string;
}): boolean {
  return (
    params.escrow.razorpayOrderId === params.orderId &&
    params.escrow.razorpayPaymentId === params.paymentId &&
    getOperationsBookingEscrowLinkError(params) === null
  );
}

export function getOperationsBookingPendingEscrowReassignmentError(params: {
  escrow: OperationsBookingEscrowForLink;
  posterUid: string;
  bookingOrderId: string;
  allowedTaskIds: string[];
}): string | null {
  const { escrow } = params;
  if (escrow.posterUid !== params.posterUid) {
    return 'Escrow customer does not match the booking customer';
  }
  if (escrow.status !== 'pending' || escrow.paymentStatus !== 'pending') {
    return 'Only pending, uncaptured escrows can be reassigned';
  }
  if (
    escrow.refundedAt ||
    !Number.isFinite(escrow.refundedAmountInPaise) ||
    escrow.refundedAmountInPaise > 0
  ) {
    return 'Refunded escrows cannot be reassigned';
  }
  if (escrow.currency.toUpperCase() !== 'INR') {
    return 'Only INR escrows can be reassigned';
  }
  const pendingTaskId = `booknow-pending-${params.bookingOrderId}`;
  const escrowTaskIds = [escrow.taskId, ...(escrow.associatedTaskIds || [])];
  if (
    !escrowTaskIds.some((id) => params.allowedTaskIds.includes(id)) &&
    !(escrow.bookingOrderId === params.bookingOrderId && escrow.taskId === pendingTaskId)
  ) {
    return 'Pending escrow is linked to a different task';
  }
  if (!escrow.razorpayOrderId) {
    return 'Pending escrow must have a Razorpay order ID';
  }
  return null;
}

export function isReassignablePendingOperationsTransaction(params: {
  transaction: OperationsBookingTransactionForLink;
  posterUid: string;
  amount?: number;
  orderId: string;
  paymentId: string;
}): boolean {
  const { transaction } = params;
  return (
    transaction.userId === params.posterUid &&
    (params.amount === undefined || transaction.amount === params.amount) &&
    transaction.razorpayOrderId === params.orderId &&
    (!transaction.razorpayPaymentId ||
      transaction.razorpayPaymentId === params.paymentId) &&
    ['created', 'authorized', 'pending'].includes(transaction.status)
  );
}
