'use strict';

/**
 * The demo UPI payment and the simulated refund (contracts/ondemand.md sections
 * 2 and 3). W1 owns this file.
 *
 *   pay({opId, jobId, result: "success"|"fail"})
 *       success: quoted, with an option chosen -> paid. Dispatch (W2) starts by
 *       itself when it sees job.updated in state "paid"; this file never calls it.
 *       fail: payment.status "failed" and payment.failures + 1; the second
 *       failure flags payment_failed. The job stays quoted, so the customer can
 *       try again.
 *   refund({opId, jobId})
 *       cancelled, when something was paid -> refunded. cancel() in jobs.js calls it.
 */

const crypto = require('node:crypto');
const jobs = require('./jobs');

const { change, enter, addFlag, refuse, why, fail, iso } = jobs._internal;

const demoRef = (prefix) => `${prefix}-${crypto.randomInt(1000, 10000)}`;

function pay({ opId, jobId, result } = {}) {
  return change(opId, jobId, (job) => {
    if (!['success', 'fail'].includes(result)) return fail('invalid', { fields: ['result'] });
    const no = why(job, 'paid');
    if (no) return refuse(job, 'paid', no);
    const option = job.options.find((o) => o.id === job.chosenOptionId);
    if (!option) return refuse(job, 'paid', 'no_option');
    const failures = job.payment.failures || 0;
    if (result === 'fail') {
      job.payment = { ...job.payment, amountPaise: option.payNowPaise, status: 'failed', failures: failures + 1 };
      if (failures + 1 >= 2) addFlag(job, 'payment_failed');
      return { paid: false };
    }
    job.payment = { ...job.payment, amountPaise: option.payNowPaise, status: 'paid', ref: demoRef('DEMO-UPI'), paidAt: iso(), failures };
    enter(job, 'paid', 'customer');
    return { paid: true };
  });
}

function refund({ opId, jobId } = {}) {
  return change(opId, jobId, (job) => {
    const no = why(job, 'refunded');
    if (no) return refuse(job, 'refunded', no);
    job.payment = { ...job.payment, status: 'refunded', refundRef: demoRef('DEMO-RF'), refundedAt: iso() };
    enter(job, 'refunded', 'system');
    return { refundPaise: job.payment.amountPaise };
  });
}

module.exports = { pay, refund };
