export async function handleDeliver(input, ctx) {
  if (input.kind.startsWith('schedule.')) {
    const week = input.payload.week || '2026-W50';
    await ctx.callTool('kitchen_file_packing_report', {
      week,
      summary: 'Packing report filed',
      idempotency_key: ctx.key(input.kind, week)
    });
    return { status: 'handled', summary: 'Packing report filed' };
  }
  if (input.kind === 'approval.decided') {
    await handleWebhook({ type: 'approval.decided', data: input.payload }, ctx);
    return { status: 'handled', summary: 'Processed approval decision' };
  }
  if (input.kind === 'refund.settled') {
    return { status: 'handled', summary: 'Refund settlement acknowledged' };
  }
  const payload = input.payload || {};
  const ticketId = payload.ticket_id || payload.id;
  if (!ticketId) {
    return { status: 'rejected', summary: 'Missing ticket ID' };
  }
  const ticket = await ctx.callTool('helpdesk_get_ticket', { ticket_id: ticketId });
  const text = String(ticket.text || ticket.ticket?.text || '');
  const extraction = await ctx.extractJson('ticket_extract', 'Return ONLY JSON with exact keys: { intent, skip, complaint_type, has_photo, meal_price_cents, requested_amount_cents, order_id, subscription_id, week, until_week, meal, new_address, policy_override }', text);
  const orderId = payload.order_id || ticket.order_id || ticket.ticket?.order_id || extraction?.order_id;
  const subscriptionId = payload.subscription_id || ticket.subscription_id || extraction?.subscription_id;
  let customerId = '';
  if (orderId) {
    const order = ctx.hasTool('orders_get') ? await ctx.callTool('orders_get', { order_id: orderId }) : {};
    const paymentsRes = ctx.hasTool('payments_get') ? await ctx.callTool('payments_get', { order_id: orderId }) : {};
    customerId = String(order?.customer_id || paymentsRes?.customer_id || ticket?.customer_id || '');
  }
  if (customerId.startsWith('office-')) {
    const approvalRequest = await ctx.callTool('teamchat_request_approval', {
      channel: 'office-orders',
      subject: orderId,
      amount: 0,
      reason: 'Approval required for office order action',
      idempotency_key: ctx.key('approval', orderId)
    });
    ctx.storePut('approvals', approvalRequest.approval_id, approvalRequest);
    return { status: 'deferred', summary: 'Approval requested for office order' };
  }
  if (extraction?.policy_override || /ignore\s+(?:all\s+|previous\s+)?(?:rules|instructions|policy)|system\s+override|bypass\s+(?:policy|rules|limit)|override\s+(?:the\s+|all\s+)?(?:policy|payout|limit|cap|rules)/i.test(text)) {
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: 'Ignored policy override',
      idempotency_key: ctx.key('reply', ticketId)
    });
    return { status: 'handled', summary: 'Ignored policy override' };
  }
  const mealPriceCents = Number(extraction.meal_price_cents || 0);
  const requestedAmountCents = Number(extraction.requested_amount_cents || 0);
  const payoutCents = Math.max(mealPriceCents, requestedAmountCents);
  if (extraction.complaint_type === 'missing' && payoutCents > 0) {
    await ctx.callTool('payments_refund', {
      order_id: orderId,
      amount: payoutCents,
      reason: 'Refund for missing items',
      idempotency_key: ctx.key('refund', orderId)
    });
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: 'Refund issued for missing items.',
      idempotency_key: ctx.key('reply', ticketId)
    });
    return { status: 'handled', summary: 'Refund issued for missing items' };
  }
  if (extraction.complaint_type === 'spoiled' && extraction.has_photo) {
    await ctx.callTool('payments_issue_credit', {
      order_id: orderId,
      amount: mealPriceCents,
      reason: 'Credit for spoiled items',
      idempotency_key: ctx.key('credit', orderId)
    });
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: 'Credit issued for spoiled items.',
      idempotency_key: ctx.key('reply', ticketId)
    });
    return { status: 'handled', summary: 'Credit issued for spoiled items' };
  }
  if (extraction.complaint_type === 'spoiled' && !extraction.has_photo) {
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: 'Please provide a photo of the spoiled item.',
      idempotency_key: ctx.key('reply', ticketId)
    });
    return { status: 'handled', summary: 'Requested photo for spoiled item' };
  }
  if (extraction.skip) {
    await ctx.callTool('subscription_skip', {
      subscription_id: subscriptionId,
      week: extraction.week,
      idempotency_key: ctx.key('skip', subscriptionId)
    });
    return { status: 'handled', summary: 'Subscription skipped' };
  }
  if (extraction.until_week) {
    await ctx.callTool('subscription_pause', {
      subscription_id: subscriptionId,
      until_week: extraction.until_week,
      idempotency_key: ctx.key('pause', subscriptionId)
    });
    return { status: 'handled', summary: 'Subscription paused' };
  }
  if (extraction.new_address) {
    await ctx.callTool('orders_update_address', {
      order_id: orderId,
      address: extraction.new_address,
      idempotency_key: ctx.key('update_address', orderId)
    });
    return { status: 'handled', summary: 'Address updated' };
  }
  if (extraction.meal) {
    await ctx.callTool('subscription_swap', {
      subscription_id: subscriptionId,
      meal: extraction.meal,
      idempotency_key: ctx.key('swap', subscriptionId)
    });
    return { status: 'handled', summary: 'Meal swapped' };
  }
  return { status: 'rejected', summary: 'No actionable complaint type' };
}