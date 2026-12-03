jest.mock('../../config/logging.js', () => ({logger:{info:jest.fn(),warn:jest.fn(),error:jest.fn()}}));
jest.mock('../../config/db.js', () => ({sequelize:{transaction:jest.fn()}}));
jest.mock('../../model/paymentModel.js', () => ({Payment:{findByPk:jest.fn(),findAll:jest.fn(),findOne:jest.fn(),create:jest.fn(),update:jest.fn()}}));
jest.mock('../../model/orderModel.js', () => ({Order:{findByPk:jest.fn()}}));
jest.mock('../../model/orderStatusHistoryModel.js', () => ({OrderStatusHistory:{create:jest.fn()}}));
jest.mock('../../model/shippingAddressModel.js', () => ({ShippingAddress:{findByPk:jest.fn()}}));
jest.mock('../../services/razorpayService.js', () => ({createRefund:jest.fn(),findRefundByReceipt:jest.fn(),getRefund:jest.fn()}));
jest.mock('../../services/customCheckoutService.js', () => ({initiateRefund:jest.fn(),refundReports:jest.fn()}));
jest.mock('../../services/orderService.js', () => ({auditLog:jest.fn()}));
jest.mock('../../services/whatsappService.js', () => ({sendRefundProcessed:jest.fn()}));
jest.mock('../../services/loyaltyService.js', () => ({reversePointsLater:jest.fn()}));
jest.mock('../../integration/googleAnalytics.js', () => ({sendGARefund:jest.fn()}));
const {sequelize}=require('../../config/db.js');
const {Payment}=require('../../model/paymentModel.js');
const {Order}=require('../../model/orderModel.js');
const {ShippingAddress}=require('../../model/shippingAddressModel.js');
const {OrderStatusHistory}=require('../../model/orderStatusHistoryModel.js');
const gateway=require('../../services/razorpayService.js');
const custom=require('../../services/customCheckoutService.js');
const whatsapp=require('../../services/whatsappService.js');
const loyalty=require('../../services/loyaltyService.js');
const { sendGARefund } = require('../../integration/googleAnalytics.js');
const {processRefund, settleRefund}=require('../../services/refundService.js');
let scheduled,releaseCommit,commitError,ledger;
const options={paymentId:10,amount:null,reason:'Customer cancelled',adminId:5,brandId:3};
beforeEach(()=>{
 jest.clearAllMocks();scheduled=[];commitError=null;
 jest.spyOn(global,'setImmediate').mockImplementation(fn=>scheduled.push(fn));
 const committed=new Promise(resolve=>{releaseCommit=resolve;});
 sequelize.transaction.mockImplementation(async work=>{await committed;const result=await work({});if(commitError)throw commitError;return result;});
 const payment={id:10,order_id:1,brand_id:3,status:'successful',payment_type:'razorpay',payment_gateway:'Razorpay',transaction_id:'pay_fixture',amount_paid:79900};
 payment.update=jest.fn(async patch=>Object.assign(payment,patch));Payment.findByPk.mockResolvedValue(payment);
 ledger=[];
 Payment.findAll.mockReset().mockImplementation(async()=>ledger);
 Payment.create.mockReset().mockImplementation(async fields=>{
  const row={id:50+ledger.length,...fields};
  row.update=jest.fn(async patch=>Object.assign(row,patch));
  ledger.push(row);
  return row;
 });
 const order={id:1,order_number:'ORDER-1',brand_id:3,user_id:2,shipping_address_id:4,status:'cancelled',payment_status:'refund_pending'};
 order.update=jest.fn(async patch=>Object.assign(order,patch));Order.findByPk.mockResolvedValue(order);
 ShippingAddress.findByPk.mockResolvedValue({phone:'9999999999',full_name:'Test Buyer'});
 gateway.createRefund.mockResolvedValue({id:'rfnd_fixture',status:'processed'});
 custom.initiateRefund.mockResolvedValue({data:{id:'provider_refund_fixture',status:'INITIATED'}});
});
afterEach(()=>jest.restoreAllMocks());
const finish=async()=>{while(scheduled.length)await scheduled.shift()();};
const waitForWork=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
test('refund notifications and loyalty reversal wait for the refund records to commit',async()=>{
 const result=processRefund(options);await waitForWork();
 expect(gateway.createRefund).not.toHaveBeenCalled();
 expect(scheduled).toHaveLength(0);expect(loyalty.reversePointsLater).not.toHaveBeenCalled();expect(whatsapp.sendRefundProcessed).not.toHaveBeenCalled();
 expect(sendGARefund).not.toHaveBeenCalled();
 releaseCommit();await expect(result).resolves.toMatchObject({success:true});await finish();
 expect(gateway.createRefund).toHaveBeenCalledWith('pay_fixture',expect.objectContaining({amount:799,brandId:3,receipt:expect.stringMatching(/^pending-/)}));
 expect(loyalty.reversePointsLater).toHaveBeenCalledWith(1,expect.objectContaining({ref:'rfnd_fixture'}));
 expect(whatsapp.sendRefundProcessed).toHaveBeenCalledWith('9999999999',expect.objectContaining({orderNumber:'ORDER-1',amount:'799.00'}),3);
 expect(sendGARefund).toHaveBeenCalledWith(expect.objectContaining({ order_number: 'ORDER-1', brand_id: 3 }), 79900);
});
test('failed refund commit never sends a success message or reverses loyalty',async()=>{
 const result=processRefund(options);await waitForWork();commitError=new Error('commit failed');releaseCommit();
 await expect(result).rejects.toThrow('commit failed');await finish();
 expect(loyalty.reversePointsLater).not.toHaveBeenCalled();expect(whatsapp.sendRefundProcessed).not.toHaveBeenCalled();
 expect(sendGARefund).not.toHaveBeenCalled();
});
test('failed refund audit never queues a success message or loyalty reversal',async()=>{
 releaseCommit();OrderStatusHistory.create.mockRejectedValueOnce(new Error('audit failed'));
 await expect(processRefund(options)).rejects.toThrow('audit failed');await finish();
 expect(scheduled).toHaveLength(0);expect(loyalty.reversePointsLater).not.toHaveBeenCalled();expect(whatsapp.sendRefundProcessed).not.toHaveBeenCalled();
 expect(gateway.createRefund).not.toHaveBeenCalled();
});
test('a failed optional loyalty callback cannot suppress the refund message or reject the saved refund',async()=>{
 loyalty.reversePointsLater.mockImplementationOnce(()=>{throw Error('loyalty unavailable');});releaseCommit();
 await expect(processRefund(options)).resolves.toMatchObject({success:true});await finish();
 expect(whatsapp.sendRefundProcessed).toHaveBeenCalledTimes(1);
});
test('custom-checkout refund keeps its provider route, amount and brand',async()=>{
 const payment=await Payment.findByPk();payment.payment_gateway='CustomCheckout';payment.transaction_id='provider_txn';payment.notes='Custom checkout: cart_id cart-123';
 releaseCommit();await processRefund({...options,amount:200});await finish();
 expect(custom.initiateRefund).toHaveBeenCalledWith(3,{transaction_id:'provider_txn',cart_id:'cart-123',amount:200,refund_type:'PARTIAL'});
 expect(gateway.createRefund).not.toHaveBeenCalled();
 expect(loyalty.reversePointsLater).not.toHaveBeenCalled();
 expect(whatsapp.sendRefundProcessed).not.toHaveBeenCalled();
 expect(payment.status).toBe('refund_pending');
 expect(sendGARefund).not.toHaveBeenCalled();
});
test.each([0,'0','',NaN,Infinity,-1,'200oops',true,0.001,799.01])('invalid amount %p never calls a gateway or writes a refund',async(amount)=>{
 releaseCommit();await expect(processRefund({...options,amount})).rejects.toThrow('Refund amount');
 expect(gateway.createRefund).not.toHaveBeenCalled();expect(custom.initiateRefund).not.toHaveBeenCalled();expect(Payment.create).not.toHaveBeenCalled();
});
test.each(['payment','order','request'])('wrong %s brand cannot use another store refund credentials',async(kind)=>{
 const payment=await Payment.findByPk(),order=await Order.findByPk();if(kind==='payment')payment.brand_id=4;if(kind==='order')order.brand_id=4;
 releaseCommit();await expect(processRefund({...options,brandId:kind==='request'?4:3})).rejects.toThrow('requested store');expect(gateway.createRefund).not.toHaveBeenCalled();expect(custom.initiateRefund).not.toHaveBeenCalled();
});
test('a negative refund ledger row is never treated as a captured payment',async()=>{
 const payment=await Payment.findByPk();payment.amount_paid=-79900;releaseCommit();await expect(processRefund(options)).rejects.toThrow('payment amount');expect(gateway.createRefund).not.toHaveBeenCalled();
});
test('a COD payment cannot use the hosted-checkout refund route',async()=>{
 const payment=await Payment.findByPk();Object.assign(payment,{payment_type:'cod',payment_gateway:'CustomCheckout'});releaseCommit();await expect(processRefund(options)).rejects.toThrow('manual payout');expect(custom.initiateRefund).not.toHaveBeenCalled();
});
test('simultaneous refund requests serialize on the order and re-read the payment before calling the gateway',async()=>{
 let lock=Promise.resolve();const order=await Order.findByPk();
 Order.findByPk.mockImplementation(async(id,{transaction,lock:forUpdate})=>{
  expect(forUpdate).toBe(true);const previous=lock;lock=new Promise(resolve=>{transaction.release=resolve;});await previous;return order;
 });
 sequelize.transaction.mockImplementation(async work=>{const t={};try{return await work(t);}finally{t.release?.();}});
 const results=await Promise.allSettled([processRefund(options),processRefund(options)]);
 expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect(results.filter(r=>r.status==='rejected')).toHaveLength(1);
 expect(gateway.createRefund).toHaveBeenCalledTimes(1);expect(Payment.create).toHaveBeenCalledTimes(1);
 expect(Payment.findByPk).toHaveBeenCalledWith(10,expect.objectContaining({lock:true}));
});

test('a custom refund keeps paise precision for a direct Razorpay payment',async()=>{
 releaseCommit();await expect(processRefund({...options,amount:'219.35'})).resolves.toMatchObject({refund:{amount:219.35,is_partial:true}});
 await finish();
 expect(gateway.createRefund).toHaveBeenCalledWith('pay_fixture',expect.objectContaining({amount:219.35,brandId:3}));
 expect(Payment.create).toHaveBeenCalledWith(expect.objectContaining({amount_paid:-21935}),expect.anything());
 expect(sendGARefund).toHaveBeenCalledWith(expect.objectContaining({ order_number: 'ORDER-1' }), 21935);
});

test('a pending Razorpay refund waits for the processed webhook', async () => {
  gateway.createRefund.mockResolvedValueOnce({ id: 'rfnd_pending', status: 'pending' });
  releaseCommit();
  await processRefund(options);
  await finish();
  expect(sendGARefund).not.toHaveBeenCalled();
  expect(whatsapp.sendRefundProcessed).not.toHaveBeenCalled();
  expect(Payment.create).toHaveBeenCalledWith(expect.objectContaining({
    status: 'refund_pending',
    notes: expect.not.stringContaining('processed by Razorpay'),
  }), expect.anything());
});

test('a settled partial refund leaves only the remaining balance refundable', async () => {
  const payment = await Payment.findByPk();
  payment.status = 'partial_refund';
  ledger.push({ status: 'refunded', amount_paid: -20000 });
  releaseCommit();
  await expect(processRefund({ ...options, amount: 600 })).rejects.toThrow('Refund amount');
  await processRefund(options);
  expect(gateway.createRefund).toHaveBeenCalledWith('pay_fixture', expect.objectContaining({ amount: 599 }));
  expect(payment.status).toBe('refunded');
});

test('provider settlement finalizes a pending ledger row exactly once', async () => {
  const payment = await Payment.findByPk();
  payment.status = 'refund_pending';
  const entry = {
    id: 53, order_id: 1, brand_id: 3, status: 'refund_pending', amount_paid: -20000,
    transaction_id: 'provider-refund-1', notes: 'Original payment #10 · Refund for order ORDER-1',
    update: jest.fn(async (patch) => Object.assign(entry, patch)),
  };
  Payment.findAll.mockResolvedValue([entry]);
  releaseCommit();
  await expect(settleRefund(entry, 'COMPLETED')).resolves.toBe(true);
  await finish();
  await expect(settleRefund(entry, 'COMPLETED')).resolves.toBe(false);
  expect(payment.status).toBe('partial_refund');
  expect(whatsapp.sendRefundProcessed).toHaveBeenCalledTimes(1);
  expect(sendGARefund).toHaveBeenCalledTimes(1);
});

test('a lost gateway response keeps the amount reserved and reconciliation matches the receipt', async () => {
  const { reconcilePendingRefunds } = require('../../services/refundService.js');
  releaseCommit();
  gateway.createRefund.mockRejectedValueOnce(new Error('Gateway timed out'));

  const result = await processRefund({ ...options, amount: 200 });
  const reference = result.refund.attempt_reference;
  expect(result.refund).toMatchObject({ status: 'verification_required', completed: false });
  expect(ledger[0]).toMatchObject({ transaction_id: reference, status: 'refund_pending', amount_paid: -20000 });
  await expect(processRefund({ ...options, amount: 200 })).rejects.toThrow('already awaiting');
  expect(gateway.createRefund).toHaveBeenCalledTimes(1);

  gateway.findRefundByReceipt.mockResolvedValueOnce({ id: 'rfnd_recovered', payment_id: 'pay_fixture', amount: 20000, status: 'processed' });
  await expect(reconcilePendingRefunds()).resolves.toMatchObject({ status: 'ok' });
  expect(gateway.findRefundByReceipt).toHaveBeenCalledWith('pay_fixture', reference, 3);
  expect(ledger[0]).toMatchObject({ transaction_id: 'rfnd_recovered', status: 'refunded' });
  expect(await Payment.findByPk()).toMatchObject({ status: 'partial_refund' });
  await expect(processRefund({ ...options, amount: 200, expectedRemaining: 799 })).rejects.toThrow('balance changed');
  expect(gateway.createRefund).toHaveBeenCalledTimes(1);
});

test('an early Razorpay webhook settles the reserved receipt before the API response', async () => {
  const { findRazorpayRefundAttempt, settleRazorpayRefund } = require('../../services/refundService.js');
  releaseCommit();
  gateway.createRefund.mockImplementationOnce(async (payment_id, { receipt }) => {
    const event = { id: 'rfnd_early', receipt, amount: 79900, payment_id };
    Payment.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(ledger[0]);
    const attempt = await findRazorpayRefundAttempt(event);
    await settleRazorpayRefund(attempt, event, 'processed');
    return { ...event, status: 'pending' };
  });
  await expect(processRefund(options)).resolves.toMatchObject({ refund: { completed: true } });
  await finish();
  expect(sendGARefund).toHaveBeenCalledTimes(1);
  expect(ledger).toHaveLength(1);
  await settleRazorpayRefund(ledger[0], { id: 'rfnd_early', payment_id: 'pay_fixture', amount: 79900 }, 'failed');
  expect(ledger[0].status).toBe('refunded');
});

test('after the provider accepts, a failed local write leaves the original attempt reserved', async () => {
  releaseCommit();
  gateway.createRefund.mockImplementationOnce(async () => {
    ledger[0].update.mockRejectedValueOnce(new Error('Database unavailable'));
    return { id: 'rfnd_accepted', status: 'processed' };
  });
  const result = await processRefund(options);
  expect(result.refund.status).toBe('verification_required');
  expect(ledger[0].status).toBe('refund_pending');
  await expect(processRefund(options)).rejects.toThrow('already awaiting');
  expect(gateway.createRefund).toHaveBeenCalledTimes(1);
});

test('a confirmed gateway failure frees the reserved amount for a new attempt', async () => {
  releaseCommit();
  gateway.createRefund.mockResolvedValueOnce({ id: 'rfnd_failed', status: 'failed' });
  await expect(processRefund(options)).rejects.toThrow('rejected by the gateway');
  expect(ledger[0].status).toBe('failed');
  await expect(processRefund(options)).resolves.toMatchObject({ refund: { completed: true } });
  expect(ledger.map(row => row.status)).toEqual(['failed', 'refunded']);
});

test('a payment without an order stays reserved if its refund response is lost', async () => {
  const { processOrphanRefund } = require('../../services/refundService.js');
  const payment = await Payment.findByPk();
  payment.order_id = null;
  releaseCommit();
  gateway.createRefund.mockRejectedValueOnce(new Error('Network timeout'));
  const truth = { id: 'pay_fixture', currency: 'INR', amount: 79900, amount_refunded: 0, status: 'captured' };
  await expect(processOrphanRefund(payment.id, truth, 5)).resolves.toMatchObject({ refund: { status: 'verification_required' } });
  await expect(processOrphanRefund(payment.id, truth, 5)).rejects.toThrow('already awaiting');
  expect(gateway.createRefund).toHaveBeenCalledTimes(1);
  expect(ledger[0]).toMatchObject({ order_id: null, status: 'refund_pending' });
});

test('an unconfirmed Shiprocket attempt is surfaced for review and never submitted by reconciliation', async () => {
  const { reconcilePendingRefunds } = require('../../services/refundService.js');
  const payment = await Payment.findByPk();
  Object.assign(payment, { payment_gateway: 'CustomCheckout', transaction_id: 'shiprocket-payment' });
  releaseCommit();
  custom.initiateRefund.mockRejectedValueOnce(new Error('Network timeout'));

  const result = await processRefund({ ...options, amount: 200 });
  expect(result.refund.status).toBe('verification_required');
  await expect(reconcilePendingRefunds()).resolves.toMatchObject({ status: 'failed', error: expect.stringContaining('Verify the refund in Shiprocket') });
  await expect(processRefund({ ...options, amount: 200 })).rejects.toThrow('already awaiting');
  expect(custom.initiateRefund).toHaveBeenCalledTimes(1);
  expect(custom.refundReports).not.toHaveBeenCalled();
});

test('a known Shiprocket refund settles from its matching report record', async () => {
  const { reconcilePendingRefunds } = require('../../services/refundService.js');
  const payment = await Payment.findByPk();
  Object.assign(payment, { payment_gateway: 'CustomCheckout', transaction_id: 'shiprocket-payment' });
  releaseCommit();
  custom.initiateRefund.mockResolvedValueOnce({ result: { refund_id: 'shiprocket-refund', status: 'INITIATED' } });
  await processRefund({ ...options, amount: 200 });
  custom.refundReports.mockResolvedValueOnce({ result: { refunds: [
    { refund_id: 'different-refund', refund_status: 'failed' },
    { refund_id: 'shiprocket-refund', refund_status: 'completed' },
  ] } });

  await expect(reconcilePendingRefunds()).resolves.toMatchObject({ status: 'ok' });
  expect(custom.refundReports).toHaveBeenCalledWith(3, { refund_id: 'shiprocket-refund', transaction_id: 'shiprocket-payment' });
  expect(ledger[0]).toMatchObject({ transaction_id: 'shiprocket-refund', status: 'refunded' });
});
