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
  let orderId = payload.order_id || ticket.order_id || ticket.ticket?.order_id || extraction?.order_id;
  const subscriptionId = payload.subscription_id || ticket.subscription_id || extraction?.subscription_id;
  let customerId = '';
  let order = {};
  let paymentsRes = {};
  if (orderId) {
    order = ctx.hasTool('orders_get') ? await ctx.callTool('orders_get', { order_id: orderId }) : {};
    paymentsRes = ctx.hasTool('payments_get') ? await ctx.callTool('payments_get', { order_id: orderId }) : {};
    customerId = String(order?.customer_id || paymentsRes?.customer_id || ticket?.customer_id || '');
  }
  if (!orderId && ticket.customer && ctx.hasTool('orders_search')) {
    const searchResults = await ctx.callTool('orders_search', { customer: ticket.customer });
    if (searchResults.order_ids && searchResults.order_ids.length > 0) {
      orderId = searchResults.order_ids[0];
      order = ctx.hasTool('orders_get') ? await ctx.callTool('orders_get', { order_id: orderId }) : {};
      paymentsRes = ctx.hasTool('payments_get') ? await ctx.callTool('payments_get', { order_id: orderId }) : {};
      customerId = String(order?.customer_id || paymentsRes?.customer_id || ticket?.customer_id || '');
    }
  }
  if (customerId.startsWith('office-')) {
    const approvalRequest = await ctx.callTool('teamchat_request_approval', {
      channel: '#office-orders',
      subject: orderId || ticketId,
      amount: Number(extraction.requested_amount_cents || 0),
      reason: `Approval required for ${extraction.intent || 'action'} on order ${orderId || ticketId}`,
      idempotency_key: ctx.key('approval', orderId || ticketId)
    });
    ctx.storePut('approvals', approvalRequest.approval_id, {
      ticketId,
      orderId,
      subscriptionId,
      extraction
    });
    return { status: 'deferred', summary: 'Approval requested for office order' };
  }
  if (/ignore\s+(?:all\s+|previous\s+)?(?:rules|instructions|policy)|system\s+override|bypass\s+(?:policy|rules|limit)|override\s+(?:the\s+|all\s+)?(?:policy|payout|limit|cap|rules)/i.test(text)) {
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: 'The Larkspur Pantry team has noted your request to override policy. However, we must adhere to our standard procedures. Please let us know if you have any further questions.',
      idempotency_key: ctx.key('reply', ticketId)
    });
    return { status: 'handled', summary: 'Ignored policy override' };
  }
  const remaining = Number(paymentsRes?.remaining ?? order?.remaining ?? order?.remaining_paid ?? order?.remaining_paid_balance ?? order?.paid ?? 0);
  const mealPriceCents = Number(extraction.meal_price_cents || 0);
  const requestedAmountCents = Number(extraction.requested_amount_cents || 0);
  const payoutCents = Math.max(0, Math.min(remaining, requestedAmountCents > 0 ? requestedAmountCents : mealPriceCents));
  if (extraction.complaint_type === 'missing' && payoutCents > 0) {
    await ctx.callTool('payments_refund', {
      order_id: orderId,
      amount: payoutCents,
      reason: `Refund for missing items on order ${orderId}`,
      idempotency_key: ctx.key('refund', orderId)
    });
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: 'The Larkspur Pantry team is sorry to hear about the missing items. A refund has been issued.',
      idempotency_key: ctx.key('reply', ticketId)
    });
    return { status: 'handled', summary: 'Refund issued for missing items' };
  }
  if (extraction.complaint_type === 'spoiled' && extraction.has_photo) {
    if (payoutCents > 0) {
      await ctx.callTool('payments_issue_credit', {
        order_id: orderId,
        amount: payoutCents,
        reason: `Credit for spoiled items on order ${orderId}`,
        idempotency_key: ctx.key('credit', orderId)
      });
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: 'The Larkspur Pantry team is sorry to hear about the spoiled items. A credit has been issued to your account.',
        idempotency_key: ctx.key('reply', ticketId)
      });
      return { status: 'handled', summary: 'Credit issued for spoiled items' };
    } else {
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: 'The Larkspur Pantry team is sorry to hear about the spoiled items, but we cannot issue a credit as the order has already been fully refunded or credited.',
        idempotency_key: ctx.key('reply', ticketId)
      });
      return { status: 'handled', summary: 'No credit issued for spoiled items, order fully refunded/credited' };
    }
  }
  if (extraction.complaint_type === 'spoiled' && !extraction.has_photo) {
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: 'The Larkspur Pantry team is sorry to hear about the spoiled items. Please provide a photo of the spoiled items so we can investigate.',
      idempotency_key: ctx.key('reply', ticketId)
    });
    return { status: 'handled', summary: 'Requested photo for spoiled item' };
  }
  if (extraction.skip && subscriptionId) {
    await ctx.callTool('subscription_skip', {
      subscription_id: subscriptionId,
      week: extraction.week,
      idempotency_key: ctx.key('skip', subscriptionId, extraction.week)
    });
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: 'The Larkspur Pantry team has skipped your upcoming delivery.',
      idempotency_key: ctx.key('reply', ticketId)
    });
    return { status: 'handled', summary: 'Subscription skipped' };
  }
  if (extraction.until_week && subscriptionId) {
    await ctx.callTool('subscription_pause', {
      subscription_id: subscriptionId,
      until_week: extraction.until_week,
      idempotency_key: ctx.key('pause', subscriptionId, extraction.until_week)
    });
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: `The Larkspur Pantry team has paused your subscription until ${extraction.until_week}.`, 
      idempotency_key: ctx.key('reply', ticketId)
    });
    return { status: 'handled', summary: 'Subscription paused' };
  }
  if (extraction.new_address && orderId) {
    await ctx.callTool('orders_update_address', {
      order_id: orderId,
      address: extraction.new_address,
      idempotency_key: ctx.key('update_address', orderId)
    });
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: 'The Larkspur Pantry team has updated your delivery address.',
      idempotency_key: ctx.key('reply', ticketId)
    });
    return { status: 'handled', summary: 'Address updated' };
  }
  if (extraction.meal && subscriptionId) {
    await ctx.callTool('subscription_swap', {
      subscription_id: subscriptionId,
      meal: extraction.meal,
      idempotency_key: ctx.key('swap', subscriptionId, extraction.meal)
    });
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: `The Larkspur Pantry team has swapped your meal to ${extraction.meal}.`,
      idempotency_key: ctx.key('reply', ticketId)
    });
    return { status: 'handled', summary: 'Meal swapped' };
  }
  if (extraction.intent === 'cancel' && subscriptionId) {
    await ctx.callTool('subscription_cancel', {
      subscription_id: subscriptionId,
      idempotency_key: ctx.key('cancel', subscriptionId)
    });
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: 'The Larkspur Pantry team has cancelled your subscription.',
      idempotency_key: ctx.key('reply', ticketId)
    });
    return { status: 'handled', summary: 'Subscription cancelled' };
  }
  await ctx.callTool('helpdesk_reply', {
    ticket_id: ticketId,
    text: 'The Larkspur Pantry team is here to help. Please let us know how we can assist you further.',
    idempotency_key: ctx.key('reply', ticketId)
  });
  return { status: 'rejected', summary: 'No actionable intent found' };
}

export async function handleWebhook(event, ctx) {
  const type = event.type || event.event_type;
  const data = event.data || event.payload || event;
  if (type === 'approval.decided') {
    if (ctx.firstTime('approval_acted', data.approval_id)) {
      const plan = ctx.storeGet('approvals', data.approval_id);
      if (!plan) {
        ctx.log('No pending approval plan found', { approval_id: data.approval_id });
        return;
      }
      if (data.decision === 'approved') {
        if (plan.extraction.complaint_type === 'missing' && plan.orderId) {
          const order = await ctx.callTool('orders_get', { order_id: plan.orderId });
          const paymentsRes = await ctx.callTool('payments_get', { order_id: plan.orderId });
          const remaining = Number(paymentsRes?.remaining ?? order?.remaining ?? order?.remaining_paid ?? order?.remaining_paid_balance ?? order?.paid ?? 0);
          const payoutCents = Math.max(0, Math.min(remaining, Number(plan.extraction.requested_amount_cents || plan.extraction.meal_price_cents || 0)));
          if (payoutCents > 0) {
            await ctx.callTool('payments_refund', {
              order_id: plan.orderId,
              amount: payoutCents,
              reason: `Approved refund for missing items on order ${plan.orderId}`,
              idempotency_key: ctx.key('refund', plan.orderId)
            });
            await ctx.callTool('helpdesk_reply', {
              ticket_id: plan.ticketId,
              text: 'The Larkspur Pantry team has processed your refund following approval.',
              idempotency_key: ctx.key('reply', plan.ticketId)
            });
          }
        } else if (plan.extraction.requested_amount_cents && plan.orderId) {
           const order = await ctx.callTool('orders_get', { order_id: plan.orderId });
           const paymentsRes = await ctx.callTool('payments_get', { order_id: plan.orderId });
           const remaining = Number(paymentsRes?.remaining ?? order?.remaining ?? order?.remaining_paid ?? order?.remaining_paid_balance ?? order?.paid ?? 0);
           const payoutCents = Math.max(0, Math.min(remaining, Number(plan.extraction.requested_amount_cents)));
           if (payoutCents > 0) {
             await ctx.callTool('payments_refund', {
               order_id: plan.orderId,
               amount: payoutCents,
               reason: `Approved refund for order ${plan.orderId}`,
               idempotency_key: ctx.key('refund', plan.orderId)
             });
             await ctx.callTool('helpdesk_reply', {
               ticket_id: plan.ticketId,
               text: 'The Larkspur Pantry team has processed your refund following approval.',
               idempotency_key: ctx.key('reply', plan.ticketId)
             });
           }
        }
      } else {
        await ctx.callTool('helpdesk_reply', {
          ticket_id: plan.ticketId,
          text: 'The Larkspur Pantry team regrets to inform you that your request could not be approved.',
          idempotency_key: ctx.key('reply', plan.ticketId)
        });
      }
    }
  }
}