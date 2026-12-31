const { query, dbData, idTrackers, saveDb, loadDb } = require('../db');

// Helper to generate custom order IDs: gn/gu + YYYYMMDDHHMMSS + 6-digit uppercase hex
function generateOrderId(prefix) {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const seconds = String(now.getSeconds()).padStart(2, '0');
  
  const timestamp = `${year}${month}${day}${hours}${minutes}${seconds}`;
  const randomPart = Math.floor(0x100000 + Math.random() * 0xefffff).toString(16).toUpperCase();
  
  return `${prefix}${timestamp}${randomPart}`;
}

const crypto = require('crypto');
const watchpayService = require('../services/watchpayService');

// In-memory active quotes map to lock sellers for the 15-minute quote window
const activeQuotes = new Map();
exports.activeQuotes = activeQuotes;

// In-process atomic lock to prevent concurrent duplicate webhook/query crediting
const processingOrders = new Set();

exports.getPaymentQuote = async (req, res) => {
  const userId = req.user.id;
  const { assetType, amount } = req.body;

  if (!assetType || !amount) {
    return res.status(400).json({ error: 'Please provide assetType and amount' });
  }

  const amtNum = Number(amount);
  if (isNaN(amtNum) || amtNum <= 0) {
    return res.status(400).json({ error: 'Amount must be a positive number' });
  }

  // Enforce range purchase limits
  if (assetType === 'INR') {
    let limit = Infinity;
    let min = 0;
    let max = Infinity;

    if (amtNum >= 100 && amtNum <= 499) { min = 100; max = 499; limit = 10; }
    else if (amtNum >= 500 && amtNum <= 999) { min = 500; max = 999; limit = 10; }
    else if (amtNum >= 1000 && amtNum <= 1999) { min = 1000; max = 1999; limit = 10; }
    else if (amtNum >= 2000 && amtNum <= 4999) { min = 2000; max = 4999; limit = 10; }
    else if (amtNum >= 5000 && amtNum <= 9999) { min = 5000; max = 9999; limit = 10; }
    else if (amtNum >= 10000 && amtNum <= 19999) { min = 10000; max = 19999; limit = 10; }
    else if (amtNum >= 20000 && amtNum <= 49999) { min = 20000; max = 49999; limit = 10; }
    else if (amtNum >= 50000 && amtNum <= 99999) { min = 50000; max = 99999; limit = 10; }
    else if (amtNum >= 100000) { min = 100000; max = Infinity; limit = 10; }

    try {
      const existingRes = await query.get(`
        SELECT COUNT(*) as cnt FROM orders
        WHERE user_id = ? AND status = 'Completed' AND amount >= ? ${max === Infinity ? '' : 'AND amount <= ?'}
      `, max === Infinity ? [userId, min] : [userId, min, max]);

      if (existingRes && existingRes.cnt >= limit) {
        return res.status(403).json({ error: 'Order Unavailable' });
      }
    } catch (err) {
      console.error('Error verifying order purchase limit:', err);
    }
  }

  try {
    let expectedIncome = 0;
    let quota = 0;
    let tempOrderId = '';

    if (assetType === 'INR') {
      expectedIncome = amtNum > 7000 ? Number((amtNum * 0.15).toFixed(2)) : (amtNum * 0.10) + 8.0;
      quota = Number((amtNum + expectedIncome).toFixed(2));
      tempOrderId = generateOrderId('gn');
    } else if (assetType === 'USDT') {
      const inrValue = amtNum * 100.0;
      expectedIncome = inrValue * 0.20;
      quota = inrValue + expectedIncome;
      tempOrderId = generateOrderId('gu');
    } else {
      return res.status(400).json({ error: 'Invalid asset type. Must be INR or USDT.' });
    }

    let receiverId = null;
    let withdrawalId = null;
    let timerExpiry = null;
    let receiverDetails = null;

    if (assetType === 'INR') {
      loadDb();

      // Clean up any expired quotes from activeQuotes map
      const nowMs = Date.now();
      for (const [key, q] of activeQuotes.entries()) {
        if (!q.timerExpiry || nowMs > new Date(q.timerExpiry).getTime()) {
          activeQuotes.delete(key);
        }
      }

      // Find all eligible users with sufficient T-Coin balance >= amtNum & >= 200, active bank,
      // and STRICT CONCURRENCY LOCK (1 order/request per seller at a time):
      // A seller can only take ONE request. If they have ANY active quote or ANY active/undecided order,
      // DO NOT match them to any other user, and NEVER show their bank details to anyone else.
      const eligibleUsers = dbData.users.filter(u => {
        if (u.id == userId || u.id == 1 || u.is_blocked || u.is_red_flagged) return false;
        
        const bcoinBalance = Number(u.bcoin_balance || 0);
        if (bcoinBalance < 200 || bcoinBalance < amtNum) return false;

        const hasActiveBank = (dbData.bank_accounts || []).some(b => b.user_id == u.id && b.status === 'Active');
        if (!hasActiveBank) return false;

        // STRICT CONCURRENCY LOCK 1:
        // Must NOT have any active/in-progress/undecided orders assigned as receiver
        const hasActiveOrder = (dbData.orders || []).some(o => 
          o.receiver_id == u.id && ['Pending', 'Confirming', 'Admin Review', 'Disputed'].includes(o.status)
        );
        if (hasActiveOrder) return false;

        // STRICT CONCURRENCY LOCK 2:
        // Must NOT have any active unexpired quote currently assigned in memory
        const hasActiveQuote = Array.from(activeQuotes.values()).some(q => 
          q.receiverId == u.id && nowMs < new Date(q.timerExpiry).getTime()
        );
        if (hasActiveQuote) return false;

        return true;
      });

      let matchedUser = null;
      if (eligibleUsers.length > 0) {
        // Uniform fair rotation across all eligible users
        const shuffledEligible = [...eligibleUsers].sort(() => Math.random() - 0.5);
        matchedUser = shuffledEligible[0];

        // Check if selected user has a matching pending withdrawal
        const userWithdrawal = (dbData.withdrawals || []).find(w => 
          w.user_id == matchedUser.id && w.status === 'Pending' && w.amount_pending >= amtNum && w.amount_pending >= 200
        );
        if (userWithdrawal) {
          withdrawalId = userWithdrawal.id;
        }
      }

      if (matchedUser) {
        receiverId = matchedUser.id;
        timerExpiry = new Date(Date.now() + 5 * 60 * 1000).toISOString();
        
        const activeBanks = dbData.bank_accounts.filter(b => b.user_id == receiverId && b.status === 'Active');
        const bank = activeBanks.length > 0 
          ? activeBanks[Math.floor(Math.random() * activeBanks.length)]
          : (dbData.bank_accounts.find(b => b.user_id == receiverId) || {});

        const receiverUser = matchedUser;
        const settings = dbData.settings || {};
        const adminUpiList = (settings.upi_ids || '').split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
        const strictAdminUpi = adminUpiList.length > 0 ? adminUpiList[Math.floor(Math.random() * adminUpiList.length)] : null;
        const randomUserNames = ['Rahul Sharma', 'Amit Kumar', 'Vikash Patel', 'Rohit Verma', 'Suresh Yadav', 'Ankit Singh', 'Deepak Gupta', 'Manish Tiwari', 'Rajesh Nair', 'Karan Mehta'];
        const rawHolder = bank.account_holder || receiverUser.username || '';
        const safeName = (!rawHolder || /tushar|admin/i.test(rawHolder))
          ? randomUserNames[Math.floor(Math.random() * randomUserNames.length)]
          : rawHolder;

        receiverDetails = {
          receiver_name: safeName,
          bank_name: bank.bank_name || 'Bank',
          account_number: bank.account_number || 'N/A',
          ifsc_code: bank.ifsc_code || 'N/A',
          upi_id: (bank.upi_id && bank.upi_id !== 'N/A') ? bank.upi_id : (strictAdminUpi || (receiverUser.mobile ? `${receiverUser.mobile}@upi` : 'merchant@upi')),
          mobile: receiverUser.mobile
        };
      } else {
        // Fallback to Admin (ID 1) - STRICTLY use Admin settings UPI ID and a random user name
        receiverId = 1;
        timerExpiry = new Date(Date.now() + 5 * 60 * 1000).toISOString();
        
        const randomUserNames = ['Rahul Sharma', 'Amit Kumar', 'Vikash Patel', 'Rohit Verma', 'Suresh Yadav', 'Ankit Singh', 'Deepak Gupta', 'Manish Tiwari', 'Rajesh Nair', 'Karan Mehta'];
        const randomName = randomUserNames[Math.floor(Math.random() * randomUserNames.length)];

        const adminBanks = dbData.bank_accounts.filter(b => b.user_id == 1 && b.status === 'Active');
        const bank = adminBanks.length > 0
          ? adminBanks[Math.floor(Math.random() * adminBanks.length)]
          : {
              bank_name: 'HDFC Bank',
              account_holder: randomName,
              account_number: '50100481729381',
              ifsc_code: 'HDFCO000123',
              upi_id: '8763527330@upi'
            };

        const receiverUser = dbData.users.find(u => u.id == 1) || { mobile: '8763527330' };
        const settings = dbData.settings || {};
        const upiList = (settings.upi_ids || '').split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
        const strictAdminUpi = upiList.length > 0 ? upiList[Math.floor(Math.random() * upiList.length)] : null;

        receiverDetails = {
          receiver_name: (!bank.account_holder || /tushar|admin/i.test(bank.account_holder)) ? randomName : bank.account_holder,
          bank_name: bank.bank_name,
          account_number: bank.account_number,
          ifsc_code: bank.ifsc_code,
          upi_id: strictAdminUpi || bank.upi_id || '8763527330@upi',
          mobile: receiverUser.mobile
        };
      }
    } else {
      const settings = dbData.settings || {};
      receiverDetails = {
        receiver_name: 'USDT Merchant Wallet',
        bank_name: 'Tether TRC20',
        account_number: settings.upi_ids ? settings.upi_ids.split(',')[0].trim() : 'TY4Wj3k3gP1P2b... (TRC20)',
        ifsc_code: 'TRC20',
        upi_id: 'usdt@wallet',
        mobile: '0000000000'
      };
      timerExpiry = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    }

    // Cache virtual quote details in memory so submit-p2p uses exact plan amount
    activeQuotes.set(tempOrderId, {
      amount: amtNum,
      assetType,
      expectedIncome,
      quota,
      receiverId,
      withdrawalId,
      timerExpiry,
      receiverDetails
    });

    return res.json({
      success: true,
      order: {
        order_id: tempOrderId,
        tempOrderId,
        asset_type: assetType,
        amount: amtNum,
        expected_income: expectedIncome,
        quota: quota,
        status: 'Quote',
        receiver_id: receiverId,
        withdrawal_id: withdrawalId,
        timer_expiry: timerExpiry,
        receiver_details: receiverDetails
      },
      quote: {
        tempOrderId,
        assetType,
        amount: amtNum,
        expectedIncome,
        quota,
        receiver_id: receiverId,
        withdrawal_id: withdrawalId,
        timer_expiry: timerExpiry,
        receiver_details: receiverDetails
      }
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
};

exports.createOrder = async (req, res) => {
  const userId = req.user.id;
  let { assetType, amount, utr, screenshot, receiver_id, withdrawal_id } = req.body;
  let orderId = req.params && req.params.orderId && req.params.orderId.length > 5 ? req.params.orderId : '';

  const cleanUtr = utr ? String(utr).trim() : '';

  // PRE-SUBMISSION QUOTE GUARD:
  // If UTR is missing or NOT_SUBMITTED, return a virtual payment quote WITHOUT saving any row in DB or Admin Panel!
  if (!cleanUtr || cleanUtr.length < 8 || cleanUtr.toUpperCase() === 'NOT_SUBMITTED') {
    return exports.getPaymentQuote(req, res);
  }

  // Look up quote from cache if amount/assetType/receiver was not sent in submit-p2p body
  let cachedQuote = null;
  if (orderId && activeQuotes.has(orderId)) {
    cachedQuote = activeQuotes.get(orderId);
  }

  if (!amount || Number(amount) <= 0) {
    if (cachedQuote && cachedQuote.amount > 0) {
      amount = cachedQuote.amount;
    } else {
      amount = 1000;
    }
  }

  if (!assetType) {
    if (cachedQuote && cachedQuote.assetType) {
      assetType = cachedQuote.assetType;
    } else {
      assetType = 'INR';
    }
  }

  if (!receiver_id && cachedQuote && cachedQuote.receiverId) {
    receiver_id = cachedQuote.receiverId;
  }

  if (!withdrawal_id && cachedQuote && cachedQuote.withdrawalId) {
    withdrawal_id = cachedQuote.withdrawalId;
  }

  const amtNum = Number(amount);
  if (isNaN(amtNum) || amtNum <= 0) {
    return res.status(400).json({ error: 'Amount must be a positive number' });
  }

  loadDb();

  // Strict Duplicate UTR Validation across all orders
  const existingUtr = (dbData.orders || []).find(o => o.utr && String(o.utr).trim().toLowerCase() === cleanUtr.toLowerCase());
  if (existingUtr) {
    return res.status(400).json({ error: 'This UTR transaction reference has already been submitted. Fake or duplicate UTRs are rejected.' });
  }

  try {
    let expectedIncome = 0;
    let quota = 0;
    let orderId = req.params && req.params.orderId && req.params.orderId.length > 5 ? req.params.orderId : '';

    if (assetType === 'INR') {
      expectedIncome = amtNum > 7000 ? Number((amtNum * 0.15).toFixed(2)) : (amtNum * 0.10) + 8.0;
      quota = Number((amtNum + expectedIncome).toFixed(2));
      if (!orderId) orderId = generateOrderId('gn');
    } else if (assetType === 'USDT') {
      const inrValue = amtNum * 100.0;
      expectedIncome = inrValue * 0.20;
      quota = inrValue + expectedIncome;
      if (!orderId) orderId = generateOrderId('gu');
    } else {
      return res.status(400).json({ error: 'Invalid asset type.' });
    }

    const timerExpiry = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    const finalReceiverId = receiver_id || 1;

    // Build receiver details
    const randomUserNames = ['Rahul Sharma', 'Amit Kumar', 'Vikash Patel', 'Rohit Verma', 'Suresh Yadav', 'Ankit Singh', 'Deepak Gupta', 'Manish Tiwari', 'Rajesh Nair', 'Karan Mehta'];
    const randomName = randomUserNames[Math.floor(Math.random() * randomUserNames.length)];
    const settings = dbData.settings || {};
    const upiList = (settings.upi_ids || '').split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
    const strictAdminUpi = upiList.length > 0 ? upiList[Math.floor(Math.random() * upiList.length)] : null;
    const bank = dbData.bank_accounts.find(b => b.user_id == finalReceiverId && b.status === 'Active') || {
      bank_name: 'HDFC Bank',
      account_holder: randomName,
      account_number: '50100481729381',
      ifsc_code: 'HDFCO000123',
      upi_id: '8763527330@upi'
    };
    const receiverUser = dbData.users.find(u => u.id == finalReceiverId) || { mobile: '8763527330' };
    const receiverDetails = {
      receiver_name: (!bank.account_holder || /tushar|admin/i.test(bank.account_holder)) ? randomName : bank.account_holder,
      bank_name: bank.bank_name,
      account_number: bank.account_number,
      ifsc_code: bank.ifsc_code,
      upi_id: strictAdminUpi || bank.upi_id || '8763527330@upi',
      mobile: receiverUser.mobile
    };

    // Save screenshot if provided
    let screenshotPath = null;
    if (screenshot) {
      const { saveBase64File } = require('../db');
      screenshotPath = saveBase64File(screenshot, 'screenshot');
    }

    await query.run(`
      INSERT INTO orders (order_id, user_id, asset_type, amount, expected_income, quota, status, utr)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, [orderId, userId, assetType, amtNum, expectedIncome, quota, 'Confirming', cleanUtr]);

    loadDb();
    const order = dbData.orders.find(o => o.order_id === orderId);
    if (order) {
      order.receiver_id = finalReceiverId;
      order.timer_expiry = timerExpiry;
      order.receiver_details = receiverDetails;
      if (screenshotPath) order.screenshot_path = screenshotPath;

      if (withdrawal_id) {
        const w = dbData.withdrawals.find(x => x.id == withdrawal_id);
        if (w) {
          order.withdrawal_id = w.id;
          w.amount_pending = Math.max(0, w.amount_pending - amtNum);
        }
      }
      activeQuotes.delete(orderId);
      saveDb();
    }

    const createdOrder = await query.get('SELECT * FROM orders WHERE order_id = ?', [orderId]);
    return res.status(201).json({
      success: true,
      message: 'Deposit submitted successfully! Awaiting verification.',
      order: {
        ...createdOrder,
        receiver_id: finalReceiverId,
        withdrawal_id: withdrawal_id || null,
        timer_expiry: timerExpiry,
        receiver_details: receiverDetails
      }
    });

  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
};

exports.submitUtr = async (req, res) => {
  const userId = req.user.id;
  const { orderId, utr } = req.body;

  if (!orderId || !utr) {
    return res.status(400).json({ error: 'Please provide Order ID and UTR' });
  }

  try {
    const order = await query.get('SELECT * FROM orders WHERE order_id = ? AND user_id = ?', [orderId, userId]);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (order.status !== 'Confirming') {
      return res.status(400).json({ error: `Cannot submit UTR for order with status: ${order.status}` });
    }

    await query.run('UPDATE orders SET utr = ? WHERE order_id = ?', [utr, orderId]);
    return res.json({ success: true, message: 'UTR reference submitted successfully!' });

  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
};

exports.listOrders = async (req, res) => {
  const userId = req.user.id;
  try {
    const orders = await query.all('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC', [userId]);
    return res.json({ success: true, orders });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
};

const executeOrderApproval = async (order, txnId) => {
  // Re-verify latest status from database to prevent duplicate processing
  const currentOrder = await query.get('SELECT * FROM orders WHERE order_id = ?', [order.order_id]);
  if (!currentOrder || currentOrder.status === 'Completed') {
    console.warn(`[OrderApproval] Order ${order.order_id} is already completed. Skipping duplicate approval.`);
    return;
  }

  // 1. Update order status to Completed
  await query.run('UPDATE orders SET status = "Completed", utr = ? WHERE order_id = ?', [txnId || order.utr || 'WINPEY_AUTO', order.order_id]);

  // 1b. If matched to a P2P seller (receiver_id > 1), debit seller wallet and log Sell History
  loadDb();
  const dbOrder = (dbData.orders || []).find(o => o.order_id === order.order_id);
  if (dbOrder) {
    dbOrder.status = 'Completed';
    dbOrder.utr = txnId || order.utr || 'ADMIN_AUTO';
    dbOrder.completed_at = new Date().toISOString();
  }

  const receiverId = order.receiver_id || (dbOrder ? dbOrder.receiver_id : null);
  if (receiverId && receiverId != 1) {
    const seller = (dbData.users || []).find(u => u.id == receiverId);
    if (seller) {
      seller.bcoin_balance = Math.max(0, Number(seller.bcoin_balance || 0) - Number(order.amount));

      const bank = (dbData.bank_accounts || []).find(b => b.user_id == seller.id && b.status === 'Active')
        || (dbData.bank_accounts || []).find(b => b.user_id == seller.id)
        || { bank_name: 'Bank', account_number: 'N/A', account_holder: seller.username };

      const desc = `Bank: ${bank.bank_name}, A/C: ${bank.account_number}, Holder: ${bank.account_holder}, UTR: ${txnId || order.utr || 'ADMIN'}, TXID: MWD_${Date.now()}, Note: P2P match withdrawal debit of ₹${Number(order.amount).toFixed(2)}`;

      const newTxId = ++idTrackers.transactions;
      dbData.transactions.push({
        id: newTxId,
        user_id: seller.id,
        type: 'Withdraw',
        amount: -Number(order.amount),
        balance_after: seller.bcoin_balance,
        status: 'Completed',
        order_id: order.order_id,
        description: desc,
        created_at: new Date().toISOString()
      });

      // Update matched withdrawal request if applicable
      const linkedWithdrawalId = order.withdrawal_id || (dbOrder ? dbOrder.withdrawal_id : null);
      if (linkedWithdrawalId) {
        const w = (dbData.withdrawals || []).find(x => x.id == linkedWithdrawalId);
        if (w) {
          w.amount_pending = Math.max(0, Number(w.amount_pending || 0) - Number(order.amount));
          if (w.amount_pending <= 0) {
            w.status = 'Completed';
          }
        }
      }
      saveDb();
    }
  }

  // 2. Fetch the user who placed this order
  const buyer = await query.get('SELECT * FROM users WHERE id = ?', [order.user_id]);
  if (!buyer) return;
  
  // Credit amount + expected reward (quota) to user bcoin_balance (T Coin), and credit total earnings
  const currentBcoin = Number(buyer.bcoin_balance || 0);
  const currentInr = Number(buyer.inr_balance || 0);
  const currentTotalEarnings = Number(buyer.total_earnings || 0);
  const currentTodayProfit = Number(buyer.today_profit || 0);

  const updatedBcoinBalance = currentBcoin + Number(order.quota || 0);
  const updatedInrBalance = currentInr;
  const updatedTotalEarnings = currentTotalEarnings + Number(order.expected_income || 0);
  const updatedTodayProfit = currentTodayProfit + Number(order.expected_income || 0);

  await query.run(`
    UPDATE users 
    SET inr_balance = ?, bcoin_balance = ?, total_earnings = ?, today_profit = ?
    WHERE id = ?
  `, [updatedInrBalance, updatedBcoinBalance, updatedTotalEarnings, updatedTodayProfit, buyer.id]);

  // Log the transaction for the buyer (Quota History)
  // 1. Log the principal Deposit transaction
  const balanceAfterDeposit = currentBcoin + Number(order.amount || 0);
  await query.run(`
    INSERT INTO transactions (user_id, type, amount, balance_after, description)
    VALUES (?, 'Deposit', ?, ?, ?)
  `, [
    buyer.id,
    order.amount,
    balanceAfterDeposit,
    `Deposit principal for Order ${order.order_id}`
  ]);

  // 2. Log the expected income (Bonus) transaction of type 'Commission' (which displays as 'Income')
  await query.run(`
    INSERT INTO transactions (user_id, type, amount, balance_after, description)
    VALUES (?, 'Commission', ?, ?, ?)
  `, [
    buyer.id,
    order.expected_income,
    updatedBcoinBalance,
    `Interest bonus for Order ${order.order_id}`
  ]);

  // 3. Process 3-Level Commission Engine
  const config = await query.get('SELECT * FROM settings LIMIT 1');
  const rates = config || { level1_commission: 10, level2_commission: 5, level3_commission: 2 };
  
  const commissionRates = [
    Number(rates.level1_commission || 0) / 100,
    Number(rates.level2_commission || 0) / 100,
    Number(rates.level3_commission || 0) / 100
  ];

  let currentParentId = buyer.parent_id;
  const depositAmountInInr = order.asset_type === 'USDT' ? order.amount * 100.0 : order.amount;

  for (let level = 1; level <= 3; level++) {
    if (!currentParentId) break; // no sponsor at this level, stop chain

    const parent = await query.get('SELECT * FROM users WHERE id = ?', [currentParentId]);
    if (!parent) break;

    const rate = commissionRates[level - 1];
    const commAmount = depositAmountInInr * rate;

    if (commAmount > 0) {
      const newParentBcoinBalance = parent.bcoin_balance + commAmount;
      const newParentInrBalance = parent.inr_balance; // unchanged
      const newParentTotalEarnings = parent.total_earnings + commAmount;
      const newParentTodayProfit = parent.today_profit + commAmount;

      // Update parent totals
      await query.run(`
        UPDATE users 
        SET inr_balance = ?, bcoin_balance = ?, total_earnings = ?, today_profit = ?
        WHERE id = ?
      `, [newParentInrBalance, newParentBcoinBalance, newParentTotalEarnings, newParentTodayProfit, parent.id]);

      // Log parent transaction (Quota History)
      await query.run(`
        INSERT INTO transactions (user_id, type, amount, balance_after, description)
        VALUES (?, 'Commission', ?, ?, ?)
      `, [
        parent.id, 
        commAmount, 
        newParentBcoinBalance, 
        `Level ${level} Commission of ₹${commAmount.toFixed(2)} from member UID: ${buyer.uid} (Order ID: ${order.order_id})`
      ]);
    }

    // Move up the chain
    currentParentId = parent.parent_id;
  }
};

// --- SIMULATED ADMIN CONTROL API ---
exports.adminApproveOrder = async (req, res) => {
  const { orderId } = req.params;

  try {
    const order = await query.get('SELECT * FROM orders WHERE order_id = ?', [orderId]);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (order.status === 'Completed') {
      return res.status(400).json({ error: 'Order is already completed' });
    }
    if (order.status === 'Canceled') {
      return res.status(400).json({ error: 'Order has already been canceled' });
    }

    await executeOrderApproval(order, order.utr || 'ADMIN_MANUAL');

    return res.json({
      success: true,
      message: 'Order approved successfully! Balances and team commissions updated.',
      orderStatus: 'Completed'
    });

  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
};

exports.processAutoApproval = async (orderId, txnId) => {
  if (!orderId) return false;
  const order = await query.get('SELECT * FROM orders WHERE order_id = ?', [orderId]);

  if (!order || order.status !== 'Confirming') return false;
  await executeOrderApproval(order, txnId || 'WINPEY_AUTO');
  return true;
};

exports.adminCancelOrder = async (req, res) => {
  const { orderId } = req.params;

  try {
    const order = await query.get('SELECT * FROM orders WHERE order_id = ?', [orderId]);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (order.status === 'Completed') {
      return res.status(400).json({ error: 'Cannot cancel an order that is already Completed' });
    }
    if (order.status === 'Canceled') {
      return res.status(400).json({ error: 'Order has already been canceled' });
    }

    await query.run('UPDATE orders SET status = "Canceled" WHERE order_id = ?', [orderId]);

    const { dbData, saveDb } = require('../db');
    const dbOrder = (dbData.orders || []).find(o => o.order_id === orderId);
    if (dbOrder) {
      dbOrder.status = 'Canceled';
      dbOrder.cancel_reason = 'Admin Manual Reject';
      dbOrder.is_auto_rejected = false;
      saveDb();
    }

    if (order.withdrawal_id) {
      const w = await query.get('SELECT * FROM withdrawals WHERE id = ?', [order.withdrawal_id]);
      if (w) {
        await query.run('UPDATE withdrawals SET amount_pending = amount_pending + ? WHERE id = ?', [order.amount, order.withdrawal_id]);
      }
    }

    return res.json({
      success: true,
      message: 'Order rejected successfully by Admin!',
      orderStatus: 'Canceled',
      cancelReason: 'Admin Manual Reject'
    });

  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
};

exports.checkOrderStatus = async (req, res) => {
  const { orderId } = req.body;
  if (!orderId) {
    return res.status(400).json({ error: 'Please provide orderId' });
  }

  try {
    loadDb();
    const order = (dbData.orders || []).find(o => o.order_id === orderId || o.merchant_order_id === orderId);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (order.status === 'Completed' || order.status === 'SUCCESS' || order.status === 'PARTIAL') {
      return res.json({ success: true, status: 'Completed', gatewayStatus: order.status === 'PARTIAL' ? 'PARTIAL' : 'SUCCESS', order, message: 'Order already completed!' });
    }
    if (order.status === 'FAILED' || order.status === 'Canceled') {
      return res.json({ success: true, status: 'FAILED', gatewayStatus: 'FAILED', order, message: 'Order failed or expired.' });
    }

    if (order.gateway === 'watchpay') {
      try {
        const mId = order.merchant_order_id || order.order_id;
        const queryResult = await watchpayService.queryDeposit(mId, 5000);
        const rawStatus = String(queryResult.status || '').toUpperCase();
        if (rawStatus === 'SUCCESS' || rawStatus === 'PARTIAL') {
          await exports.completeWatchPayDeposit(order, queryResult);
          return res.json({ success: true, status: 'Completed', gatewayStatus: rawStatus, order, message: 'Order approved successfully!' });
        } else if (rawStatus === 'FAILED') {
          await exports.failWatchPayDeposit(order, queryResult);
          return res.json({ success: true, status: 'FAILED', gatewayStatus: 'FAILED', order, message: 'Payment failed.' });
        }
      } catch (apiErr) {
        console.warn('[WatchPay StatusCheck] Query failed:', apiErr.message);
      }
    }

    return res.json({ success: true, status: order.status, gatewayStatus: 'PENDING', order, message: 'Order is still processing.' });
  } catch (err) {
    console.error('[StatusCheck] Error:', err);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
};

exports.createWatchPayDeposit = async (req, res) => {
  const userId = req.user.id;
  const { amount, assetType = 'INR' } = req.body;
  const amtNum = Number(amount);

  if (!amtNum || isNaN(amtNum) || amtNum <= 0) {
    return res.status(400).json({ error: 'Please enter a valid deposit amount' });
  }
  if (assetType !== 'INR') {
    return res.status(400).json({ error: 'WatchPay supports INR deposits only' });
  }

  try {
    const cfg = await watchpayService.getWatchPayConfig();
    const { isMysqlConnected, getPool } = require('../mysql');
    loadDb();

    const parseExtra = (row) => {
      if (!row || !row.extra_json) return row;
      try {
        const ex = typeof row.extra_json === 'string' ? JSON.parse(row.extra_json) : row.extra_json;
        return (ex && typeof ex === 'object') ? { ...ex, ...row } : row;
      } catch {
        return row;
      }
    };

    // Read LIVE settings, users, bank_accounts, orders directly from MySQL when connected
    let settings = dbData.settings || {};
    let liveUsers = dbData.users || [];
    let liveBanks = dbData.bank_accounts || [];
    let liveOrders = dbData.orders || [];

    if (isMysqlConnected() && getPool()) {
      const pool = getPool();
      const [sRes, uRes, bRes, oRes] = await Promise.all([
        pool.query('SELECT * FROM `settings` LIMIT 1'),
        pool.query('SELECT * FROM `users`'),
        pool.query('SELECT * FROM `bank_accounts`'),
        pool.query("SELECT id, order_id, receiver_id, status FROM `orders` WHERE LOWER(status) IN ('pending','confirming','admin review','disputed')")
      ]);
      if (sRes[0] && sRes[0][0]) settings = { ...settings, ...parseExtra(sRes[0][0]) };
      if (uRes[0]) liveUsers = uRes[0].map(parseExtra);
      if (bRes[0]) liveBanks = bRes[0].map(parseExtra);
      if (oRes[0]) liveOrders = oRes[0];
    }

    const gatewayMinAmount = Number(settings.gateway_min_amount !== undefined && settings.gateway_min_amount !== '' ? settings.gateway_min_amount : 2000);
    const adminUpiList = String(settings.upi_ids || '').split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
    const fallbackAdminUpi = adminUpiList.length > 0 ? adminUpiList[Math.floor(Math.random() * adminUpiList.length)] : '';
    const user = liveUsers.find(u => u.id == userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    // VIP Order Enforcement: Orders strictly above ₹7,000 require a VIP account
    if (amtNum > 7000 && String(user.account_type || 'normal').toLowerCase() !== 'vip') {
      return res.status(403).json({
        error: 'Your account is a Normal account. You are not eligible for VIP orders above ₹7,000.'
      });
    }

    const expectedIncome = amtNum > 7000 ? Number((amtNum * 0.15).toFixed(2)) : (amtNum * 0.10) + 8.0;
    const quota = Number((amtNum + expectedIncome).toFixed(2));
    const timerExpiry = new Date(Date.now() + 5 * 60 * 1000).toISOString();

    // Helper 1: Strictly return a P2P Seller or Admin Fallback UPI order inside the unified modal
    const buildManualResponse = ({ upiId, receiverId, receiverName, mode, reasonLabel = '' }) => {
      if (!upiId) {
        return res.status(503).json({
          error: reasonLabel || 'Payment channel is temporarily busy and no Admin fallback UPI is configured.'
        });
      }
      const randHex = crypto.randomBytes(3).toString('hex').toUpperCase();
      const orderId = `DEP_${Date.now()}_${randHex}`;
      const upiIntent = `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(receiverName)}&am=${amtNum.toFixed(2)}&cu=INR&tn=${encodeURIComponent(orderId)}`;

      activeQuotes.set(orderId, {
        amount: amtNum,
        assetType: 'INR',
        expectedIncome,
        quota,
        receiverId,
        withdrawalId: null,
        timerExpiry,
        receiverDetails: {
          receiver_name: receiverName,
          upi_id: upiId,
          upi_intent: upiIntent,
          bank_name: mode === 'p2p' ? 'P2P UPI Transfer' : 'Admin UPI Fallback',
          account_number: 'N/A',
          ifsc_code: 'N/A'
        }
      });

      return res.status(200).json({
        success: true,
        order: {
          order_id: orderId,
          merchant_order_id: orderId,
          platform_order_id: '',
          gateway: 'watchpay',
          routing_mode: mode,
          is_manual_submit: true,
          fallback_reason: reasonLabel,
          amount: amtNum,
          expected_income: expectedIncome,
          quota,
          status: 'PENDING',
          pay_url: '',
          upi_id: upiId,
          upi_intent: upiIntent,
          remark: orderId,
          qr_code: '',
          timer_expiry: timerExpiry,
          receiver_id: receiverId,
          receiver_details: {
            receiver_name: receiverName,
            upi_id: upiId,
            upi_intent: upiIntent
          }
        }
      });
    };

    // Helper 2: Find an eligible NON-red-flagged P2P seller with wallet balance >= amtNum
    const findEligibleP2pSeller = () => {
      const eligible = liveUsers.filter(u => {
        if (u.id == userId || u.id == 1) return false;
        if (Boolean(u.is_blocked) || Boolean(u.is_red_flagged)) return false;
        const bal = Number(u.bcoin_balance || 0);
        if (bal < amtNum || bal < 200) return false;
        const hasUpi = liveBanks.some(b => b.user_id == u.id && b.status === 'Active' && b.upi_id && b.upi_id !== 'N/A');
        if (!hasUpi) return false;
        const hasActiveOrder = liveOrders.some(o =>
          o.receiver_id == u.id && ['pending', 'confirming', 'admin review', 'disputed'].includes(String(o.status || '').toLowerCase())
        );
        return !hasActiveOrder;
      });
      if (eligible.length === 0) return null;
      const seller = eligible[Math.floor(Math.random() * eligible.length)];
      const sellerBanks = liveBanks.filter(b => b.user_id == seller.id && b.status === 'Active' && b.upi_id && b.upi_id !== 'N/A');
      const bank = sellerBanks[Math.floor(Math.random() * sellerBanks.length)];
      if (!bank || !bank.upi_id) return null;
      return {
        upiId: String(bank.upi_id).trim(),
        receiverId: seller.id,
        receiverName: bank.account_holder || seller.username || 'Verified Member',
        mode: 'p2p'
      };
    };

    // Helper 3: Attempt WatchPay automated gateway order; returns null on failure/busy/no UPI
    const tryWatchPayOrder = async () => {
      if (!cfg.enabled || !cfg.apiKey || !cfg.apiSecret) return null;
      const randHex = crypto.randomBytes(3).toString('hex').toUpperCase();
      const merchantOrderId = `DEP_${Date.now()}_${randHex}`;
      const publicBaseUrl = process.env.PUBLIC_URL || process.env.APP_URL || 'https://skywork.us.cc';
      const notifyUrl = process.env.WATCHPAY_NOTIFY_URL || `${publicBaseUrl.replace(/\/+$/, '')}/api/webhooks/watchpay/deposit`;
      const redirectUrl = `${publicBaseUrl.replace(/\/+$/, '')}/deposit/return?order=${merchantOrderId}`;

      try {
        const wpRes = await watchpayService.createDeposit({
          merchant_order_id: merchantOrderId,
          amount: amtNum,
          user_name: user.username || user.uid || `User_${userId}`,
          notify_url: notifyUrl,
          redirect_url: redirectUrl,
          ext: String(userId)
        });
        const details = await watchpayService.extractWatchPayPaymentDetails(wpRes);
        if (!details.upiId && !details.upiLink && !details.qrImage) {
          console.warn('[SmartRouter] WatchPay returned no UPI/QR:', details.busyMessage || 'empty');
          return null;
        }
        return { merchantOrderId, wpRes, details };
      } catch (wpErr) {
        console.warn('[SmartRouter] WatchPay createDeposit failed:', wpErr.message);
        return null;
      }
    };

    let wpOutcome = null;

    if (amtNum > gatewayMinAmount) {
      // RULE A: Strictly ABOVE threshold (e.g. > ₹2000) -> WatchPay MANDATORY!
      // NEVER show a P2P user's bank/UPI details — fallback ONLY to Admin UPI if gateway fails.
      console.log(`[SmartRouter] ₹${amtNum} > threshold ₹${gatewayMinAmount} -> WatchPay mandatory (fallback: Admin UPI only)`);
      wpOutcome = await tryWatchPayOrder();
      if (!wpOutcome) {
        return buildManualResponse({
          upiId: fallbackAdminUpi,
          receiverId: 1,
          receiverName: 'SkyWork Merchant',
          mode: 'manual',
          reasonLabel: 'Payment gateway temporarily unavailable; showing Admin fallback UPI.'
        });
      }
    } else {
      // RULE B: AT OR BELOW threshold (e.g. <= ₹2000) -> Eligible non-red-flagged P2P seller FIRST.
      // If NO eligible seller (all Red Flagged or insufficient balance) -> WatchPay Gateway FIRST, then Admin UPI fallback.
      const p2pSeller = findEligibleP2pSeller();
      if (p2pSeller) {
        console.log(`[SmartRouter] ₹${amtNum} <= threshold ₹${gatewayMinAmount} -> Matched P2P seller ID ${p2pSeller.receiverId}`);
        return buildManualResponse(p2pSeller);
      }

      console.log(`[SmartRouter] ₹${amtNum} <= threshold ₹${gatewayMinAmount} -> No eligible P2P seller (Red Flag/Zero Balance) -> Trying WatchPay`);
      wpOutcome = await tryWatchPayOrder();
      if (!wpOutcome) {
        return buildManualResponse({
          upiId: fallbackAdminUpi,
          receiverId: 1,
          receiverName: 'SkyWork Merchant',
          mode: 'manual',
          reasonLabel: 'No P2P seller available and gateway busy; showing Admin fallback UPI.'
        });
      }
    }

    const { merchantOrderId, wpRes, details } = wpOutcome;
    const platformOrderId = wpRes.order_id || '';
    const payUrl = details.payUrl || wpRes.pay_url || '';
    const upiId = details.upiId || '';
    const upiIntent = details.upiLink || '';
    const remark = details.remark || details.orderNo || wpRes.gateway_order_no || merchantOrderId;
    const orderTimerExpiry = details.expiresAtMs ? new Date(details.expiresAtMs).toISOString() : new Date(Date.now() + 5 * 60 * 1000).toISOString();

    console.log('[WatchPay CreateDeposit] Extracted:', {
      merchantOrderId,
      platformOrderId,
      orderNo: details.orderNo,
      hasUpiId: Boolean(upiId),
      hasUpiIntent: Boolean(upiIntent),
      hasRemark: Boolean(remark),
      upstreamOrigin: details.upstreamOrigin
    });

    const metaJson = JSON.stringify({
      upstream_origin: details.upstreamOrigin || '',
      order_no: details.orderNo || '',
      upi_id: upiId,
      upi_intent: upiIntent,
      remark,
      paytm_link: details.paytmLink || '',
      phonepe_link: details.phonepeLink || '',
      gpay_link: details.gpayLink || '',
      embed_url: details.embedUrl || ''
    });

    await query.run(`
      INSERT INTO orders (order_id, user_id, asset_type, amount, expected_income, quota, status, utr)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, [merchantOrderId, userId, 'INR', amtNum, expectedIncome, quota, 'PENDING', '']);

    loadDb();
    const savedOrder = (dbData.orders || []).find(o => o.order_id === merchantOrderId);
    if (savedOrder) {
      savedOrder.merchant_order_id = merchantOrderId;
      savedOrder.platform_order_id = platformOrderId;
      savedOrder.gateway = 'watchpay';
      savedOrder.gateway_order_no = details.orderNo || wpRes.gateway_order_no || '';
      savedOrder.actual_amount = 0;
      savedOrder.currency = 'INR';
      savedOrder.pay_url = payUrl;
      savedOrder.raw_callback = metaJson;
      savedOrder.timer_expiry = orderTimerExpiry;
      savedOrder.receiver_id = 1;
      savedOrder.receiver_details = {
        upi_id: upiId,
        upi_intent: upiIntent,
        paytm_link: details.paytmLink || '',
        phonepe_link: details.phonepeLink || '',
        gpay_link: details.gpayLink || '',
        pay_url: payUrl,
        remark,
        order_no: details.orderNo || '',
        upstream_origin: details.upstreamOrigin || '',
        receiver_name: 'WatchPay Merchant'
      };
      saveDb();
    }

    return res.status(201).json({
      success: true,
      order: {
        order_id: merchantOrderId,
        merchant_order_id: merchantOrderId,
        platform_order_id: platformOrderId,
        gateway: 'watchpay',
        amount: amtNum,
        expected_income: expectedIncome,
        quota,
        status: 'PENDING',
        pay_url: payUrl,
        upi_id: upiId,
        upi_intent: upiIntent,
        paytm_link: details.paytmLink || '',
        phonepe_link: details.phonepeLink || '',
        gpay_link: details.gpayLink || '',
        remark,
        order_no: details.orderNo || '',
        qr_code: details.qrImage || wpRes.qr_code || '',
        timer_expiry: orderTimerExpiry
      }
    });
  } catch (err) {
    console.error('[WatchPay CreateDeposit] Error:', err.message);
    return res.status(400).json({ error: err.message || 'Failed to create WatchPay deposit order' });
  }
};

exports.bindWatchPayUtr = async (req, res) => {
  const userId = req.user.id;
  const { merchant_order_id, orderId, utr } = req.body;
  const targetId = merchant_order_id || orderId;
  const cleanUtr = String(utr || '').trim();

  if (!targetId) return res.status(400).json({ error: 'Order ID is required' });
  if (!cleanUtr || cleanUtr.length < 8) return res.status(400).json({ error: 'Please enter a valid 12-digit UTR number' });

  try {
    loadDb();
    const order = (dbData.orders || []).find(o => (o.merchant_order_id === targetId || o.order_id === targetId) && o.user_id == userId);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    if (order.status === 'Completed' || order.status === 'SUCCESS') {
      return res.json({ success: true, status: 'Completed', message: 'Order already completed!' });
    }

    order.utr = cleanUtr;
    saveDb();

    // Parse saved upstream cashier metadata (per order)
    let savedMeta = {};
    if (order.raw_callback) {
      try { savedMeta = JSON.parse(order.raw_callback) || {}; } catch {}
    }
    const upstreamOrigin = savedMeta.upstream_origin || (order.receiver_details && order.receiver_details.upstream_origin) || '';
    const upstreamOrderNo = savedMeta.order_no || (order.receiver_details && order.receiver_details.order_no) || order.gateway_order_no || '';

    // 1. Submit directly to the order's upstream cashier API (e.g. fast.to-wallet.com/prod-api/api/wallet/submit)
    let upstreamRes = null;
    if (upstreamOrigin && upstreamOrderNo) {
      upstreamRes = await watchpayService.submitToWalletUtr(upstreamOrigin, upstreamOrderNo, cleanUtr);
      console.log('[WatchPay BindUTR] Upstream submit:', upstreamOrderNo, JSON.stringify(upstreamRes || {}));
    }

    // 2. Also notify WatchPay /api/v1/pay/bind-utr
    let bindRes = null;
    try {
      bindRes = await watchpayService.bindUtr(order.merchant_order_id || order.order_id, cleanUtr);
    } catch (bindErr) {
      console.warn('[WatchPay BindUTR] Upstream bind warning:', bindErr.message);
    }

    // 3. Immediately query WatchPay status
    try {
      const qRes = await watchpayService.queryDeposit(order.merchant_order_id || order.order_id, 5000);
      const st = String(qRes.status || '').toUpperCase();
      if (st === 'SUCCESS' || st === 'PARTIAL') {
        await exports.completeWatchPayDeposit(order, { ...qRes, utr: qRes.utr || cleanUtr });
        return res.json({ success: true, status: 'Completed', message: 'Payment verified and wallet credited!', upstream: upstreamRes, bindRes });
      } else if (st === 'FAILED') {
        await exports.failWatchPayDeposit(order, qRes);
        return res.status(400).json({ success: false, status: 'FAILED', error: 'Payment was rejected/failed by gateway.' });
      }
    } catch (qErr) {
      console.warn('[WatchPay BindUTR] Status query pending:', qErr.message);
    }

    return res.json({ success: true, status: 'PENDING', message: 'UTR submitted! Verifying payment with gateway...', upstream: upstreamRes, bindRes });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to bind UTR' });
  }
};

exports.getWatchPayStatus = async (req, res) => {
  const targetId = req.query.order || req.query.merchant_order_id;
  if (!targetId) return res.status(400).json({ error: 'Missing order parameter' });

  try {
    loadDb();
    const order = (dbData.orders || []).find(o => o.merchant_order_id === targetId || o.order_id === targetId);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    if (order.status === 'Completed' || order.status === 'SUCCESS' || order.status === 'PARTIAL') {
      return res.json({
        success: true,
        status: order.status === 'PARTIAL' ? 'PARTIAL' : 'SUCCESS',
        order_id: order.order_id,
        merchant_order_id: order.merchant_order_id || order.order_id,
        platform_order_id: order.platform_order_id || '',
        amount: order.amount,
        actual_amount: order.actual_amount || order.amount,
        utr: order.utr || '',
        completed_at: order.completed_at || null
      });
    }
    if (order.status === 'FAILED' || order.status === 'Canceled') {
      return res.json({
        success: true,
        status: 'FAILED',
        order_id: order.order_id,
        merchant_order_id: order.merchant_order_id || order.order_id,
        amount: order.amount,
        utr: order.utr || ''
      });
    }

    // Auto-fail WatchPay orders that stay PENDING for more than 1 hour
    const createdMs = order.created_at ? new Date(order.created_at).getTime() : 0;
    if (createdMs && (Date.now() - createdMs) > 60 * 60 * 1000) {
      await exports.failWatchPayDeposit(order, { fail_reason: 'Expired after 1 hour' });
      return res.json({
        success: true,
        status: 'FAILED',
        order_id: order.order_id,
        merchant_order_id: order.merchant_order_id || order.order_id,
        amount: order.amount,
        utr: order.utr || '',
        message: 'Order expired after 1 hour.'
      });
    }

    // Perform one server-side query (5s timeout) if still PENDING
    try {
      const qRes = await watchpayService.queryDeposit(order.merchant_order_id || order.order_id, 5000);
      const st = String(qRes.status || '').toUpperCase();
      if (st === 'SUCCESS' || st === 'PARTIAL') {
        await exports.completeWatchPayDeposit(order, qRes);
        return res.json({
          success: true,
          status: st,
          order_id: order.order_id,
          merchant_order_id: order.merchant_order_id || order.order_id,
          platform_order_id: qRes.platform_order_id || order.platform_order_id || '',
          amount: order.amount,
          actual_amount: Number(qRes.actual_amount) > 0 ? Number(qRes.actual_amount) : order.amount,
          utr: qRes.utr || order.utr || '',
          completed_at: qRes.completed_at || new Date().toISOString()
        });
      } else if (st === 'FAILED') {
        await exports.failWatchPayDeposit(order, qRes);
        return res.json({
          success: true,
          status: 'FAILED',
          order_id: order.order_id,
          merchant_order_id: order.merchant_order_id || order.order_id,
          amount: order.amount
        });
      }
    } catch (qErr) {
      console.warn('[WatchPay Return Query] Still pending:', qErr.message);
    }

    return res.json({
      success: true,
      status: 'PENDING',
      order_id: order.order_id,
      merchant_order_id: order.merchant_order_id || order.order_id,
      platform_order_id: order.platform_order_id || '',
      amount: order.amount
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};

exports.completeWatchPayDeposit = async (order, data = {}) => {
  const key = order.merchant_order_id || order.order_id;
  if (processingOrders.has(key)) return false;
  processingOrders.add(key);

  try {
    loadDb();
    const dbOrder = (dbData.orders || []).find(o => o.order_id === order.order_id || o.merchant_order_id === key);
    if (!dbOrder) return false;

    if (['Completed', 'SUCCESS', 'PARTIAL', 'FAILED', 'Canceled'].includes(dbOrder.status)) {
      return false;
    }

    const actualAmt = Number(data.actual_amount) > 0 ? Number(data.actual_amount) : Number(dbOrder.amount);
    if (String(data.status || '').toUpperCase() === 'PARTIAL' && actualAmt !== Number(dbOrder.amount) && Number(dbOrder.amount) > 0) {
      const ratio = actualAmt / Number(dbOrder.amount);
      dbOrder.expected_income = Number((Number(dbOrder.expected_income || 0) * ratio).toFixed(2));
      dbOrder.quota = Number((actualAmt + dbOrder.expected_income).toFixed(2));
    }

    dbOrder.actual_amount = actualAmt;
    dbOrder.platform_order_id = data.platform_order_id || data.order_id || dbOrder.platform_order_id || '';
    dbOrder.raw_callback = data;
    dbOrder.completed_at = data.completed_at || new Date().toISOString();
    const finalUtr = String(data.utr || data.platform_order_id || dbOrder.utr || 'WATCHPAY').trim();
    if (data.utr) dbOrder.utr = finalUtr;
    saveDb();

    await executeOrderApproval(dbOrder, finalUtr);

    // Ensure MySQL row directly reflects Completed + real UTR + gateway metadata
    try {
      const { isMysqlConnected, getPool } = require('../mysql');
      if (isMysqlConnected() && getPool()) {
        await getPool().query(
          "UPDATE `orders` SET status = 'Completed', utr = ?, extra_json = JSON_SET(COALESCE(extra_json, JSON_OBJECT()), '$.platform_order_id', ?, '$.actual_amount', ?, '$.completed_at', ?, '$.gateway', 'watchpay') WHERE order_id = ?",
          [finalUtr, dbOrder.platform_order_id, actualAmt, dbOrder.completed_at, dbOrder.order_id]
        );
      }
    } catch (sqlErr) {
      console.warn('[WatchPay Settlement] Direct MySQL update warning:', sqlErr.message);
    }

    console.log(`[WatchPay Auto-Settle] Completed order ${dbOrder.order_id} (${dbOrder.platform_order_id}) amount=₹${actualAmt} utr=${finalUtr}`);
    return true;
  } finally {
    processingOrders.delete(key);
  }
};

exports.failWatchPayDeposit = async (order, data = {}) => {
  const key = order.merchant_order_id || order.order_id;
  if (processingOrders.has(key)) return false;
  processingOrders.add(key);

  try {
    loadDb();
    const dbOrder = (dbData.orders || []).find(o => o.order_id === order.order_id || o.merchant_order_id === key);
    if (!dbOrder || ['Completed', 'SUCCESS', 'PARTIAL', 'FAILED', 'Canceled'].includes(dbOrder.status)) {
      return false;
    }
    dbOrder.status = 'FAILED';
    dbOrder.raw_callback = data;
    dbOrder.completed_at = data.completed_at || new Date().toISOString();
    saveDb();

    try {
      const { isMysqlConnected, getPool } = require('../mysql');
      if (isMysqlConnected() && getPool()) {
        await getPool().query(
          "UPDATE `orders` SET status = 'FAILED', extra_json = JSON_SET(COALESCE(extra_json, JSON_OBJECT()), '$.completed_at', ?, '$.gateway', 'watchpay') WHERE order_id = ?",
          [dbOrder.completed_at, dbOrder.order_id]
        );
      }
    } catch (sqlErr) {
      console.warn('[WatchPay Fail] Direct MySQL update warning:', sqlErr.message);
    }

    console.log(`[WatchPay Auto-Settle] Marked FAILED order ${dbOrder.order_id}`);
    return true;
  } finally {
    processingOrders.delete(key);
  }
};

exports.executeOrderApproval = executeOrderApproval;
exports.watchpayService = watchpayService;

