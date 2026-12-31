const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');
dotenv.config({ path: path.resolve(__dirname, '../.env'), override: true });

const express = require('express');
const cors = require('cors');
const { initDb, query, dbData, idTrackers, saveDb, loadDb } = require('./db');

// Controllers
const authController = require('./controllers/authController');
const userController = require('./controllers/userController');
const bankController = require('./controllers/bankController');
const orderController = require('./controllers/orderController');

// Middlewares
const authMiddleware = require('./middleware/authMiddleware');
const adminAuth = require('./middleware/adminAuth');
const adminController = require('./controllers/adminController');
const { sendPushNotification } = require('./firebase');

const app = express();
const PORT = process.env.PORT || 5000;

// Enable CORS & OPTIONS Preflight - Allow all origins (web landing + admin panel + mobile app)
app.use(cors({ origin: '*' }));
app.options('*', cors());

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, Cache-Control, Pragma');
  res.header('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.header('Pragma', 'no-cache');
  res.header('Expires', '0');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

let dbInitPromise = null;
app.use(async (req, res, next) => {
  if (!dbInitPromise) {
    dbInitPromise = initDb();
  }
  try {
    await dbInitPromise;
    next();
  } catch (err) {
    console.error('[Server] Database initialization failed:', err);
    res.status(500).json({ error: 'Database initialization failed' });
  }
});

const uploadsDir = process.env.VERCEL ? '/tmp/uploads' : path.join(__dirname, '../public/uploads');
try {
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
} catch (e) {
  // Read-only filesystem in serverless
}
app.use('/uploads', express.static(uploadsDir));
app.use('/api/uploads', express.static(uploadsDir));

// Health check and root status endpoint
app.get(['/', '/api', '/api/health'], (req, res) => {
  return res.json({
    success: true,
    status: 'online',
    service: 'Sky Work Backend API',
    version: '1.0.0',
    timestamp: new Date().toISOString()
  });
});

// Route to view image proof bypassing Nginx static extensions intercepts
app.get('/api/view-image', (req, res) => {
  try {
    const { file } = req.query;
    if (!file) return res.status(400).send('File parameter is required');
    
    // Normalize both Windows and Unix slashes to safely extract pure filename
    const safeFilename = path.basename(file.replace(/\\/g, '/'));
    const filePath = path.join(uploadsDir, safeFilename);
    
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    
    if (fs.existsSync(filePath)) {
      let contentType = 'image/png';
      if (safeFilename.endsWith('.jpg') || safeFilename.endsWith('.jpeg')) {
        contentType = 'image/jpeg';
      } else if (safeFilename.endsWith('.webp')) {
        contentType = 'image/webp';
      } else if (safeFilename.endsWith('.pdf')) {
        contentType = 'application/pdf';
      }
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.sendFile(filePath);
    } else {
      return res.status(404).send('File not found');
    }
  } catch (err) {
    return res.status(500).send(err.message);
  }
});

// Static serving for uploaded screenshots/files


// Helper function to save base64 uploads
function saveBase64File(base64Str, prefix) {
  if (!base64Str) return null;
  if (base64Str.startsWith('/') || base64Str.startsWith('http')) return base64Str;
  
  try {
    const matches = base64Str.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
    if (!matches || matches.length !== 3) {
      return null;
    }
    const type = matches[1];
    const buffer = Buffer.from(matches[2], 'base64');
    
    let ext = 'png';
    if (type.includes('pdf')) ext = 'pdf';
    else if (type.includes('jpeg') || type.includes('jpg')) ext = 'jpg';
    else if (type.includes('webp')) ext = 'webp';
    
    const fileName = `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1000)}.${ext}`;
    try {
      fs.writeFileSync(path.join(uploadsDir, fileName), buffer);
      return `/uploads/${fileName}`;
    } catch (e) {
      console.warn('[Server] Upload disk write skipped in serverless:', e.message);
      return base64Str;
    }
  } catch (err) {
    console.error('Error saving base64 file:', err);
    return null;
  }
}

// Logger middleware
app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  next();
});

// --- API ROUTES ---

// 1. Authentication Router
app.post('/api/auth/send-otp', authController.sendOtp);
app.post('/api/auth/signup', authController.signup);
app.post('/api/auth/login', authController.login);
app.post('/api/auth/change-password', authMiddleware, authController.changePassword);
app.post('/api/auth/reset-password', authController.resetPassword);

// 2. User & Profile Router
app.get('/api/user/profile', authMiddleware, userController.getProfile);
app.post('/api/user/username', authMiddleware, userController.updateUsername);
app.post('/api/user/pin', authMiddleware, userController.setPin);
app.post('/api/user/task', authMiddleware, userController.completeTask);
app.post('/api/user/claim-newbie', authMiddleware, userController.claimNewbieBonus);
app.get('/api/user/team', authMiddleware, userController.getTeamDetails);
app.get('/api/user/transactions', authMiddleware, async (req, res) => {
  try {
    const list = await query.all('SELECT * FROM transactions WHERE user_id = ? ORDER BY id DESC', [req.user.id]);
    return res.json({ success: true, transactions: list });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// 3. Bank Accounts Router
app.get('/api/bank', authMiddleware, bankController.listBankAccounts);
app.post('/api/bank', authMiddleware, bankController.addBankAccount);
app.put('/api/bank/:id/toggle', authMiddleware, bankController.toggleBankAccountStatus);
app.delete('/api/bank/:id', authMiddleware, bankController.deleteBankAccount);

// 4. Orders Router
app.get('/api/orders', authMiddleware, orderController.listOrders);
app.post('/api/orders/quote', authMiddleware, orderController.getPaymentQuote);
app.post('/api/orders', authMiddleware, orderController.createOrder);
app.post('/api/orders/utr', authMiddleware, orderController.submitUtr);
app.post('/api/orders/:orderId/utr', authMiddleware, orderController.createOrder);
app.post('/api/orders/:orderId/submit-p2p', authMiddleware, orderController.createOrder);
app.post('/api/orders/check-status', authMiddleware, orderController.checkOrderStatus);
app.post('/api/orders/watchpay-create', authMiddleware, orderController.createWatchPayDeposit);
app.post('/api/orders/watchpay-bind-utr', authMiddleware, orderController.bindWatchPayUtr);
app.get('/api/orders/watchpay-status', orderController.getWatchPayStatus);

// 4b. Dynamic Carousel Banners Route
app.get('/api/sliders', async (req, res) => {
  try {
    const list = await query.all('SELECT * FROM sliders ORDER BY id DESC');
    return res.json({ success: true, sliders: list });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// 4c. Dynamic Products & Price Ranges Routes
app.get('/api/products', async (req, res) => {
  try {
    loadDb();
    
    // Start with all standard database products
    let productsList = [...dbData.products];
    
    // 1. Add dynamic P2P products generated from active pending withdrawals (min ₹200, max ₹200,000 limit)
    const pendingWithdrawals = (dbData.withdrawals || [])
      .filter(w => w.status === 'Pending' && w.amount_pending >= 200 && w.amount_pending <= 200000);
      
    pendingWithdrawals.forEach(w => {
      const seller = dbData.users.find(u => u.id == w.user_id);
      if (!seller || seller.bcoin_balance < 200 || seller.is_blocked) return;

      const bank = dbData.bank_accounts.find(b => b.user_id == seller.id && b.status === 'Active');
      if (!bank) return;

      // STRICT CONCURRENCY LOCK: User must NOT have ANY active/undecided order or active quote
      const hasActiveOrder = (dbData.orders || []).some(o => 
        o.receiver_id == seller.id && ['Pending', 'Confirming', 'Admin Review', 'Disputed'].includes(o.status)
      );
      if (hasActiveOrder) return;

      if (orderController.activeQuotes) {
        const hasActiveQuote = Array.from(orderController.activeQuotes.values()).some(q => 
          q.receiverId == seller.id && Date.now() < new Date(q.timerExpiry).getTime()
        );
        if (hasActiveQuote) return;
      }

      if (seller.bcoin_balance < 200 || seller.bcoin_balance < w.amount_pending) return;

      const amount = Math.min(w.amount_pending, 200000);
      const income = amount > 7000 ? Number((amount * 0.15).toFixed(2)) : Number((amount * 0.10 + 8).toFixed(2));
      const quota = Number((amount + income).toFixed(2));
      
      productsList.push({
        id: `p2p_withdrawal_${w.id}`,
        name: `P2P Plan - ${seller.uid}`,
        amount: amount,
        income: income,
        quota: quota,
        color: ['blue', 'red', 'green', 'purple', 'indigo'][seller.id % 5],
        type: 'Bank',
        percent: '10%+8',
        is_p2p: true,
        matched_user_id: seller.id,
        withdrawal_id: w.id
      });
    });

    // 2. Add dynamic P2P products from users with TCoin balance >= 200 (up to ₹200,000 max)
    const eligibleSellers = (dbData.users || []).filter(u => {
      if (u.id === 1 || u.is_blocked || u.bcoin_balance < 200) return false;
      const hasBank = (dbData.bank_accounts || []).some(b => b.user_id == u.id && b.status === 'Active');
      if (!hasBank) return false;

      // Ensure user is not already listed in pending withdrawals above
      const hasPendingWithdrawal = pendingWithdrawals.some(w => w.user_id == u.id);
      if (hasPendingWithdrawal) return false;

      // STRICT CONCURRENCY LOCK: User must NOT have ANY active/undecided order or active quote
      const hasActiveOrder = (dbData.orders || []).some(o => 
        o.receiver_id == u.id && ['Pending', 'Confirming', 'Admin Review', 'Disputed'].includes(o.status)
      );
      if (hasActiveOrder) return false;

      if (orderController.activeQuotes) {
        const hasActiveQuote = Array.from(orderController.activeQuotes.values()).some(q => 
          q.receiverId == u.id && Date.now() < new Date(q.timerExpiry).getTime()
        );
        if (hasActiveQuote) return false;
      }

      return u.bcoin_balance >= 200;
    });

    eligibleSellers.forEach(seller => {
      const rawAmount = Math.min(seller.bcoin_balance, 200000); // Cap at ₹2 Lakhs
      if (rawAmount >= 200) {
        const amount = Math.floor(rawAmount);
        const income = amount > 7000 ? Number((amount * 0.15).toFixed(2)) : Number((amount * 0.10 + 8).toFixed(2));
        const quota = Number((amount + income).toFixed(2));
        productsList.push({
          id: `p2p_seller_${seller.id}`,
          name: `P2P Plan - ${seller.uid}`,
          amount: amount,
          income: income,
          quota: quota,
          color: ['purple', 'indigo', 'blue', 'emerald', 'amber'][seller.id % 5],
          type: 'Bank',
          percent: '10%+8',
          is_p2p: true,
          matched_user_id: seller.id
        });
      }
    });

    // 3. Add 2 Random Auto-Orders up to ₹200,000 (2 Lakhs) for system liquidity
    const randomAmounts = [
      Math.floor(200 + Math.random() * 49800), // Random amount 1: ₹200 to ₹50,000
      Math.floor(50000 + Math.random() * 150000) // Random amount 2: ₹50,000 to ₹200,000 (2 Lakhs)
    ];

    randomAmounts.forEach((randAmt, idx) => {
      const amount = Math.min(Math.max(randAmt, 200), 200000);
      const income = amount > 7000 ? Number((amount * 0.15).toFixed(2)) : Number((amount * 0.10 + 8).toFixed(2));
      const quota = Number((amount + income).toFixed(2));
      productsList.push({
        id: `auto_order_random_${idx + 1}`,
        name: `Auto Plan #${idx + 1} - Instant`,
        amount: amount,
        income: income,
        quota: quota,
        color: idx === 0 ? 'emerald' : 'blue',
        type: 'Bank',
        percent: '10%+8',
        is_auto: true
      });
    });
    
    // Sort products by amount to display cleanly
    productsList.sort((a, b) => a.amount - b.amount);
    
    return res.json({ success: true, products: productsList });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/price-ranges', async (req, res) => {
  try {
    const list = await query.all('SELECT * FROM price_ranges');
    return res.json({ success: true, priceRanges: list });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/settings', async (req, res) => {
  try {
    const config = (await query.get('SELECT * FROM settings LIMIT 1')) || {};
    // NEVER expose watchpay_api_secret or watchpay_api_key to public/frontend
    const safeSettings = {
      level1_commission: Number(config.level1_commission ?? 10),
      level2_commission: Number(config.level2_commission ?? 5),
      level3_commission: Number(config.level3_commission ?? 2),
      telegram_link: config.telegram_link || 'https://t.me/SkyWork',
      proof_channel_link: config.proof_channel_link || 'https://t.me/skyworkxcwdrl',
      payment_mode: config.payment_mode || 'manual',
      upi_ids: config.upi_ids || '',
      watchpay_enabled: Boolean(config.watchpay_enabled),
      gateway_min_amount: Number(config.gateway_min_amount !== undefined ? config.gateway_min_amount : 2000)
    };
    return res.json({ success: true, settings: safeSettings });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// 5. Secure Admin Dashboard Router
app.post('/api/admin/auth/login', adminController.adminLogin);

// Protected Admin Management Endpoints
app.post('/api/admin/change-password', adminAuth, adminController.changeAdminPassword);
app.get('/api/admin/stats', adminAuth, adminController.getDashboardStats);
app.get('/api/admin/reports', adminAuth, adminController.getReportsData);
app.get('/api/admin/users', adminAuth, adminController.getUsersList);
app.post('/api/admin/users/:id/toggle-block', adminAuth, adminController.toggleUserBlock);
app.post('/api/admin/users/:id/toggle-red-flag', adminAuth, adminController.toggleUserRedFlag);
app.post('/api/admin/users/:id/toggle-account-type', adminAuth, adminController.toggleUserAccountType);

// ─── ADMIN WITHDRAW ORDERS (Manual Withdrawal Creation & History) ─────────────
app.get('/api/admin/withdraw-orders/lookup', adminAuth, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) return res.status(400).json({ error: 'Enter mobile number or User ID (UID).' });

    const digits = q.replace(/\D/g, '');
    const mobile10 = digits.length >= 10 ? digits.slice(-10) : q;
    const { isMysqlConnected, getPool } = require('./mysql');

    let user = null;
    let bank = null;
    if (isMysqlConnected() && getPool()) {
      const pool = getPool();
      const [uRows] = await pool.query(
        'SELECT * FROM `users` WHERE UPPER(uid) = UPPER(?) OR mobile = ? OR mobile = ? LIMIT 1',
        [q, q, mobile10]
      );
      if (uRows && uRows[0]) {
        let ex = {};
        try { ex = uRows[0].extra_json ? (typeof uRows[0].extra_json === 'string' ? JSON.parse(uRows[0].extra_json) : uRows[0].extra_json) : {}; } catch {}
        user = { ...ex, ...uRows[0] };
        const [bRows] = await pool.query('SELECT * FROM `bank_accounts` WHERE user_id = ? ORDER BY id DESC LIMIT 1', [user.id]);
        if (bRows && bRows[0]) {
          let be = {};
          try { be = bRows[0].extra_json ? (typeof bRows[0].extra_json === 'string' ? JSON.parse(bRows[0].extra_json) : bRows[0].extra_json) : {}; } catch {}
          bank = { ...be, ...bRows[0] };
        }
      }
    } else {
      const { loadDb, dbData } = require('./db');
      loadDb();
      user = (dbData.users || []).find(u =>
        String(u.uid || '').toUpperCase() === q.toUpperCase() ||
        String(u.mobile || '') === q ||
        String(u.mobile || '') === mobile10
      ) || null;
      if (user) {
        bank = (dbData.bank_accounts || []).find(b => b.user_id == user.id) || null;
      }
    }

    if (!user) return res.status(404).json({ error: 'No user found with that Mobile Number or UID.' });
    return res.json({
      success: true,
      user: {
        id: user.id,
        uid: user.uid,
        username: user.username || 'User',
        mobile: user.mobile,
        bcoin_balance: Number(user.bcoin_balance || 0),
        inr_balance: Number(user.inr_balance || 0),
        account_type: String(user.account_type || 'normal').toLowerCase() === 'vip' ? 'vip' : 'normal',
        bank_details: bank ? {
          bank_name: bank.bank_name || 'N/A',
          account_holder: bank.account_holder || 'N/A',
          account_number: bank.account_number || 'N/A',
          ifsc_code: bank.ifsc_code || 'N/A',
          upi_id: bank.upi_id || 'N/A'
        } : null
      }
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/withdraw-orders', adminAuth, async (req, res) => {
  try {
    const { isMysqlConnected, getPool } = require('./mysql');
    let rows = [];
    if (isMysqlConnected() && getPool()) {
      const [resRows] = await getPool().query(`
        SELECT t.*, u.uid as user_uid, u.mobile as user_mobile, u.username as user_name
        FROM \`transactions\` t
        LEFT JOIN \`users\` u ON t.user_id = u.id
        WHERE LOWER(t.type) = 'withdraw' AND t.amount < 0
        ORDER BY t.id DESC
        LIMIT 300
      `);
      rows = resRows.map(r => {
        let ex = {};
        try { ex = r.extra_json ? (typeof r.extra_json === 'string' ? JSON.parse(r.extra_json) : r.extra_json) : {}; } catch {}
        return {
          id: r.id,
          order_id: ex.order_id || ('WD_' + r.id),
          user_id: r.user_id,
          user_uid: r.user_uid || 'N/A',
          user_mobile: r.user_mobile || 'N/A',
          user_name: r.user_name || 'User',
          amount: Math.abs(Number(r.amount) || 0),
          balance_after: Number(r.balance_after || 0),
          description: r.description || 'Withdraw Processed',
          channel: ex.channel || (String(r.description || '').toLowerCase().includes('admin') ? 'ADMIN_MANUAL' : 'P2P_SALE'),
          note: ex.note || '',
          screenshot_path: ex.screenshot_path || '',
          created_at: r.created_at
        };
      });
    } else {
      const { loadDb, dbData } = require('./db');
      loadDb();
      rows = (dbData.transactions || [])
        .filter(t => String(t.type || '').toLowerCase() === 'withdraw' && Number(t.amount) < 0)
        .sort((a, b) => (b.id || 0) - (a.id || 0))
        .slice(0, 300)
        .map(t => {
          const u = (dbData.users || []).find(x => x.id == t.user_id) || {};
          return {
            id: t.id,
            order_id: t.order_id || ('WD_' + t.id),
            user_id: t.user_id,
            user_uid: u.uid || 'N/A',
            user_mobile: u.mobile || 'N/A',
            user_name: u.username || 'User',
            amount: Math.abs(Number(t.amount) || 0),
            balance_after: Number(t.balance_after || 0),
            description: t.description || 'Withdraw Processed',
            channel: t.channel || 'ADMIN_MANUAL',
            note: t.note || '',
            screenshot_path: t.screenshot_path || '',
            created_at: t.created_at
          };
        });
    }
    return res.json({ success: true, withdrawals: rows });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/withdraw-orders/create', adminAuth, async (req, res) => {
  try {
    const { user_id, amount, screenshot, note } = req.body || {};
    const amtNum = Number(amount);
    if (!user_id) return res.status(400).json({ error: 'Please fetch and select a valid user first.' });
    if (!amtNum || isNaN(amtNum) || amtNum <= 0) return res.status(400).json({ error: 'Enter a valid withdrawal amount greater than 0.' });
    if (!screenshot) return res.status(400).json({ error: 'Payment proof screenshot is required.' });

    const { isMysqlConnected, getPool } = require('./mysql');
    const { loadDb, dbData, saveDb } = require('./db');
    loadDb();

    let currentBal = 0;
    let userRow = null;
    if (isMysqlConnected() && getPool()) {
      const [[u]] = await getPool().query('SELECT * FROM `users` WHERE id = ? LIMIT 1', [user_id]);
      if (!u) return res.status(404).json({ error: 'User not found.' });
      userRow = u;
      currentBal = Number(u.bcoin_balance || 0);
    } else {
      userRow = (dbData.users || []).find(u => u.id == user_id);
      if (!userRow) return res.status(404).json({ error: 'User not found.' });
      currentBal = Number(userRow.bcoin_balance || 0);
    }

    if (currentBal < amtNum) {
      return res.status(400).json({ error: `Insufficient balance. User has ₹${currentBal.toFixed(2)} available.` });
    }

    const screenshotPath = saveBase64File(screenshot, 'withdraw_proof');
    if (!screenshotPath) {
      return res.status(400).json({ error: 'Invalid payment proof screenshot.' });
    }

    const orderId = 'WD_' + Date.now() + '_' + Math.floor(100 + Math.random() * 900);
    const newBal = Number((currentBal - amtNum).toFixed(2));
    const cleanNote = String(note || '').trim();
    const desc = cleanNote
      ? `Manual Withdraw by Admin (${cleanNote}) | Order: ${orderId}`
      : `Manual Withdraw by Admin | Order: ${orderId}`;
    const createdAt = new Date().toISOString();

    if (isMysqlConnected() && getPool()) {
      const pool = getPool();
      const [[maxRow]] = await pool.query('SELECT COALESCE(MAX(id), 0) AS maxId FROM `transactions`');
      const nextId = Number(maxRow.maxId || 0) + 1;
      const extraJson = JSON.stringify({
        order_id: orderId,
        channel: 'ADMIN_MANUAL',
        note: cleanNote,
        screenshot_path: screenshotPath,
        processed_by: 'admin'
      });

      await pool.query('UPDATE `users` SET bcoin_balance = ? WHERE id = ?', [newBal, user_id]);
      await pool.query(
        'INSERT INTO `transactions` (id, user_id, type, amount, balance_after, description, created_at, extra_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [nextId, user_id, 'Withdraw', -amtNum, newBal, desc, createdAt, extraJson]
      );
    } else {
      await query.run('UPDATE users SET bcoin_balance = ? WHERE id = ?', [newBal, user_id]);
      await query.run(
        'INSERT INTO transactions (user_id, type, amount, balance_after, description) VALUES (?, ?, ?, ?, ?)',
        [user_id, 'Withdraw', -amtNum, newBal, desc]
      );
    }

    // Keep in-memory dbData in sync for Sell History & stats
    const memUser = (dbData.users || []).find(u => u.id == user_id);
    if (memUser) memUser.bcoin_balance = newBal;
    dbData.transactions = dbData.transactions || [];
    dbData.transactions.push({
      id: (dbData.transactions.reduce((m, t) => Math.max(m, t.id || 0), 0)) + 1,
      order_id: orderId,
      user_id: Number(user_id),
      type: 'Withdraw',
      amount: -amtNum,
      balance_after: newBal,
      description: desc,
      channel: 'ADMIN_MANUAL',
      note: cleanNote,
      screenshot_path: screenshotPath,
      created_at: createdAt
    });
    saveDb();

    return res.status(201).json({
      success: true,
      message: `Withdrawal of ₹${amtNum.toFixed(2)} processed for UID ${userRow.uid}.`,
      new_balance: newBal,
      withdrawal: {
        order_id: orderId,
        user_id: Number(user_id),
        user_uid: userRow.uid,
        user_mobile: userRow.mobile,
        amount: amtNum,
        balance_after: newBal,
        screenshot_path: screenshotPath,
        note: cleanNote,
        created_at: createdAt
      }
    });
  } catch (err) {
    console.error('[WithdrawOrders Create] Error:', err);
    return res.status(500).json({ error: err.message || 'Failed to process withdrawal.' });
  }
});
app.get('/api/admin/orders', adminAuth, async (req, res) => {
  try {
    const { isMysqlConnected, getPool } = require('./mysql');
    const { loadDb, saveDb, dbData } = require('./db');
    loadDb();

    let list = [];
    if (isMysqlConnected() && getPool()) {
      const [rows] = await getPool().query(`
        SELECT o.*, u.uid as user_uid, u.mobile as user_mobile
        FROM \`orders\` o
        LEFT JOIN \`users\` u ON o.user_id = u.id
        ORDER BY o.id DESC
      `);
      list = rows.map(r => {
        let extra = {};
        if (r.extra_json) {
          try { extra = typeof r.extra_json === 'string' ? JSON.parse(r.extra_json) : r.extra_json; } catch {}
        }
        return { ...extra, ...r };
      });
    } else {
      list = await query.all(`
        SELECT orders.*, users.uid as user_uid, users.mobile as user_mobile
        FROM orders
        LEFT JOIN users ON orders.user_id = users.id
        ORDER BY orders.id DESC
      `);
    }

    const now = new Date();
    let autoRejectedAny = false;
    const settings = dbData.settings || {};
    const adminUpis = (settings.upi_ids || '').split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
    const strictAdminUpi = adminUpis.length > 0 ? adminUpis[0] : '';

    list.forEach(order => {
      // Detect WatchPay automated gateway orders strictly
      const isGateway = String(order.gateway || '').toLowerCase() === 'watchpay' ||
        (order.platform_order_id && String(order.platform_order_id).startsWith('ORD_'));

      order.is_gateway = isGateway;
      order.payment_channel = isGateway ? 'GATEWAY' : ((order.receiver_id && order.receiver_id != 1) ? 'P2P' : 'MANUAL');

      // Check 3-hour auto-reject threshold for stale non-completed orders
      const orderDate = new Date(order.created_at || order.createdAt || (order.timer_expiry ? new Date(order.timer_expiry).getTime() - 900000 : null));
      const hoursPassed = orderDate && !isNaN(orderDate.getTime()) ? (now.getTime() - orderDate.getTime()) / (1000 * 60 * 60) : 0;
      const stLower = String(order.status || '').toLowerCase();

      if (hoursPassed >= 3 && !['completed', 'success', 'partial', 'canceled', 'cancelled', 'failed', 'rejected'].includes(stLower)) {
        order.status = 'Canceled';
        order.cancel_reason = isGateway ? 'Auto Reject (Gateway)' : 'Auto-Reject';
        order.is_auto_rejected = true;
        autoRejectedAny = true;

        const dbOrder = (dbData.orders || []).find(o => o.order_id === order.order_id);
        if (dbOrder) {
          dbOrder.status = 'Canceled';
          dbOrder.cancel_reason = order.cancel_reason;
          dbOrder.is_auto_rejected = true;
        }
        if (order.withdrawal_id) {
          const w = (dbData.withdrawals || []).find(x => x.id == order.withdrawal_id);
          if (w) w.amount_pending += order.amount;
        }
      }

      if (isGateway) {
        // Automated Payment Gateway: NEVER stamp manual Admin UPI onto gateway orders!
        order.receiver_name = 'Payment Gateway';
        order.receiver_bank = 'WatchPay Auto';
        order.receiver_account = order.platform_order_id || order.gateway_order_no || 'AUTO';
        order.receiver_upi = '';
        order.receiver_mobile = '';
        order.gateway_state_label = ['completed', 'success', 'partial'].includes(String(order.status || '').toLowerCase())
          ? 'Auto Approve Payment Gateway'
          : (['canceled', 'cancelled', 'failed', 'rejected'].includes(String(order.status || '').toLowerCase())
            ? 'Auto Reject Payment Gateway'
            : 'Auto Gateway Processing');
      } else {
        const recId = order.receiver_id;
        let recObj = order.receiver_details;
        if (typeof recObj === 'string') {
          try { recObj = JSON.parse(recObj); } catch { recObj = null; }
        }
        if (recObj && recObj.upi_id) {
          order.receiver_name = recObj.receiver_name || (recId && recId != 1 ? 'P2P Seller' : 'Admin Account');
          order.receiver_bank = recObj.bank_name || (recId && recId != 1 ? 'P2P UPI' : 'Manual UPI');
          order.receiver_account = recObj.account_number || 'N/A';
          order.receiver_upi = recObj.upi_id;
          order.receiver_mobile = recObj.mobile || 'N/A';
        } else if (recId && recId != 1) {
          const receiverUser = (dbData.users || []).find(u => u.id == recId);
          const bankAcc = (dbData.bank_accounts || []).find(b => b.user_id == recId && b.status === 'Active') ||
                          (dbData.bank_accounts || []).find(b => b.user_id == recId);
          order.receiver_mobile = receiverUser ? receiverUser.mobile : 'N/A';
          order.receiver_uid = receiverUser ? receiverUser.uid : 'N/A';
          order.receiver_name = bankAcc ? bankAcc.account_holder : (receiverUser ? (receiverUser.username || 'P2P Seller') : 'P2P Seller');
          order.receiver_bank = bankAcc ? bankAcc.bank_name : 'Bank';
          order.receiver_account = bankAcc ? bankAcc.account_number : 'N/A';
          order.receiver_upi = (bankAcc && bankAcc.upi_id) ? bankAcc.upi_id : (receiverUser ? `${receiverUser.mobile}@upi` : 'N/A');
        } else {
          order.receiver_mobile = 'Admin';
          order.receiver_uid = 'ADMIN';
          order.receiver_name = 'Manual UPI Fallback';
          order.receiver_bank = 'Manual UPI';
          order.receiver_account = 'N/A';
          order.receiver_upi = strictAdminUpi || 'N/A';
        }
      }
    });

    if (autoRejectedAny) saveDb();
    return res.json({ success: true, orders: list });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});
app.post('/api/admin/orders/:orderId/approve', adminAuth, orderController.adminApproveOrder);
app.post('/api/admin/orders/:orderId/cancel', adminAuth, orderController.adminCancelOrder);

// Slider Banners management
app.post('/api/admin/sliders', adminAuth, async (req, res) => {
  try {
    const { image_data } = req.body;
    if (!image_data) {
      return res.status(400).json({ error: 'image_data parameter is required' });
    }
    const result = await query.run('INSERT INTO sliders (image_data) VALUES (?)', [image_data]);
    return res.json({ success: true, slider_id: result.lastID });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/sliders/:id', adminAuth, async (req, res) => {
  try {
    const result = await query.run('DELETE FROM sliders WHERE id = ?', [req.params.id]);
    return res.json({ success: true, changes: result.changes });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Product Management
app.post('/api/admin/products', adminAuth, async (req, res) => {
  try {
    const { name, amount, income, quota, color, type, percent } = req.body;
    if (!name || !amount) {
      return res.status(400).json({ error: 'name and amount are required' });
    }
    const result = await query.run(
      'INSERT INTO products (name, amount, income, quota, color, type, percent) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [name, Number(amount), Number(income || 0), Number(quota || amount), color || 'blue', type || 'Bank', percent || '']
    );
    return res.json({ success: true, product_id: result.lastID });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/products/:id', adminAuth, async (req, res) => {
  try {
    const { name, amount, income, quota, color, type, percent } = req.body;
    const result = await query.run(
      'UPDATE products SET name = ?, amount = ?, income = ?, quota = ?, color = ?, type = ?, percent = ? WHERE id = ?',
      [name, Number(amount), Number(income || 0), Number(quota || amount), color || 'blue', type || 'Bank', percent || '', req.params.id]
    );
    return res.json({ success: true, changes: result.changes });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/products/:id', adminAuth, async (req, res) => {
  try {
    const result = await query.run('DELETE FROM products WHERE id = ?', [req.params.id]);
    return res.json({ success: true, changes: result.changes });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Price Ranges Management
app.post('/api/admin/price-ranges', adminAuth, async (req, res) => {
  try {
    const { label, min_val, max_val } = req.body;
    if (!label) {
      return res.status(400).json({ error: 'label is required' });
    }
    const result = await query.run(
      'INSERT INTO price_ranges (label, min_val, max_val) VALUES (?, ?, ?)',
      [label, Number(min_val || 0), Number(max_val || 99999999)]
    );
    return res.json({ success: true, range_id: result.lastID });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/price-ranges/:id', adminAuth, async (req, res) => {
  try {
    const result = await query.run('DELETE FROM price_ranges WHERE id = ?', [req.params.id]);
    return res.json({ success: true, changes: result.changes });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Broadcast Messages API
app.get('/api/messages', async (req, res) => {
  try {
    const list = await query.all('SELECT * FROM messages ORDER BY id DESC');
    return res.json({ success: true, messages: list });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/messages', adminAuth, async (req, res) => {
  try {
    const { title, content } = req.body;
    if (!title || !content) {
      return res.status(400).json({ error: 'title and content are required' });
    }
    const result = await query.run('INSERT INTO messages (title, content) VALUES (?, ?)', [title, content]);
    
    // Send push notification to all users who have registered FCM tokens
    loadDb();
    dbData.users.forEach(user => {
      if (user.fcm_tokens && user.fcm_tokens.length > 0) {
        sendPushNotification(
          user,
          title,
          content,
          { url: '/messages' }
        );
      }
    });

    return res.json({ success: true, message_id: result.lastID });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/messages/:id', adminAuth, async (req, res) => {
  try {
    const result = await query.run('DELETE FROM messages WHERE id = ?', [req.params.id]);
    return res.json({ success: true, changes: result.changes });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Admin Settings Routes
app.get('/api/admin/settings', adminAuth, async (req, res) => {
  try {
    const config = (await query.get('SELECT * FROM settings LIMIT 1')) || {};
    // Mask WatchPay API Secret — never send raw secret to browser
    const masked = {
      ...config,
      watchpay_enabled: Boolean(config.watchpay_enabled),
      watchpay_base_url: config.watchpay_base_url || 'https://watchpay.cc',
      watchpay_api_key: config.watchpay_api_key || '',
      watchpay_api_secret: '',
      has_watchpay_secret: Boolean(config.watchpay_api_secret),
      gateway_min_amount: Number(config.gateway_min_amount !== undefined ? config.gateway_min_amount : 2000),
      winpey_api_key: undefined,
      winpey_api_secret: undefined
    };
    return res.json({ success: true, settings: masked });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/settings', adminAuth, async (req, res) => {
  try {
    const {
      level1_commission,
      level2_commission,
      level3_commission,
      telegram_link,
      proof_channel_link,
      payment_mode,
      upi_ids,
      watchpay_enabled,
      watchpay_base_url,
      watchpay_api_key,
      watchpay_api_secret,
      gateway_min_amount
    } = req.body;

    const cleanBaseUrl = String(watchpay_base_url || 'https://watchpay.cc').trim().replace(/\/+$/, '') || 'https://watchpay.cc';
    const cleanSecret = watchpay_api_secret !== undefined ? String(watchpay_api_secret).trim() : '';
    const cleanMinAmt = Number(gateway_min_amount !== undefined && gateway_min_amount !== '' ? gateway_min_amount : 2000);

    await query.run(
      'UPDATE settings SET level1_commission = ?, level2_commission = ?, level3_commission = ?, telegram_link = ?, payment_mode = ?, upi_ids = ?, proof_channel_link = ?, watchpay_enabled = ?, watchpay_base_url = ?, watchpay_api_key = ?, watchpay_api_secret = ?, watchpay_payout_enabled = ?, gateway_min_amount = ?',
      [
        Number(level1_commission || 0),
        Number(level2_commission || 0),
        Number(level3_commission || 0),
        telegram_link || "https://t.me/SkyWork",
        payment_mode || "manual",
        upi_ids || "",
        proof_channel_link || "https://t.me/skyworkxcwdrl",
        Boolean(watchpay_enabled),
        cleanBaseUrl,
        watchpay_api_key !== undefined ? String(watchpay_api_key).trim() : "",
        cleanSecret,
        false,
        Number.isFinite(cleanMinAmt) && cleanMinAmt >= 0 ? cleanMinAmt : 2000
      ]
    );
    return res.json({ success: true, message: 'Admin settings updated successfully!' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Admin Withdrawal Management Routes
app.post('/api/admin/users/:userId/withdraw', adminAuth, async (req, res) => {
  try {
    const { amount, utr } = req.body;
    const userId = req.params.userId;
    
    if (!amount || isNaN(Number(amount)) || Number(amount) <= 0) {
      return res.status(400).json({ error: 'Please enter a valid withdrawal amount greater than 0' });
    }
    if (!utr || utr.trim().length === 0) {
      return res.status(400).json({ error: 'Please enter a valid UTR number for manual processing' });
    }

    const user = await query.get('SELECT * FROM users WHERE id = ?', [userId]);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const withdrawAmt = Number(amount);
    if (user.bcoin_balance < withdrawAmt) {
      return res.status(400).json({ error: 'Insufficient TCoin balance' });
    }

    // Fetch the user's active bank details first
    const bank = await query.get('SELECT * FROM bank_accounts WHERE user_id = ? AND status = "Active" LIMIT 1', [userId]);
    if (!bank) {
      return res.status(400).json({ error: 'This user does not have an active bank account registered. Manual withdrawal cannot proceed without bank details.' });
    }

    const newBcoinBalance = user.bcoin_balance - withdrawAmt;

    // Update user balance in database
    await query.run(`
      UPDATE users 
      SET bcoin_balance = ?
      WHERE id = ?
    `, [newBcoinBalance, userId]);

    // Construct payout description containing bank info and manual UTR reference details
    const cleanUtr = utr.trim();
    const payoutId = 'MWD_' + String(Date.now()); // Manual Withdrawal Debit ID
    const desc = `Bank: ${bank.bank_name}, A/C: ${bank.account_number}, Holder: ${bank.account_holder}, UTR: ${cleanUtr}, TXID: ${payoutId}, Note: Manual withdrawal processed by administrator`;

    // Insert a Withdraw transaction
    await query.run(`
      INSERT INTO transactions (user_id, type, amount, balance_after, description)
      VALUES (?, 'Withdraw', ?, ?, ?)
    `, [
      userId,
      -withdrawAmt,
      newBcoinBalance,
      desc
    ]);

    return res.json({ 
      success: true, 
      message: `Successfully debited ₹${withdrawAmt.toFixed(2)} and logged manual UTR (${cleanUtr}).` 
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/users/:userId/withdrawals', adminAuth, async (req, res) => {
  try {
    const userId = req.params.userId;
    const withdrawals = await query.all(
      'SELECT * FROM transactions WHERE user_id = ? AND type = "Withdraw" ORDER BY id DESC',
      [userId]
    );
    return res.json({ success: true, withdrawals });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users/:userId/balance', adminAuth, async (req, res) => {
  try {
    const { bcoin_balance } = req.body;
    const userId = req.params.userId;

    if (bcoin_balance === undefined || isNaN(Number(bcoin_balance)) || Number(bcoin_balance) < 0) {
      return res.status(400).json({ error: 'Please enter a valid T Coin balance' });
    }

    const user = await query.get('SELECT * FROM users WHERE id = ?', [userId]);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const newBalance = Number(bcoin_balance);
    const oldBalance = user.bcoin_balance;

    // Update user balance in database
    await query.run('UPDATE users SET bcoin_balance = ? WHERE id = ?', [newBalance, userId]);

    // Insert a transaction entry for audit log
    const diff = newBalance - oldBalance;
    if (diff !== 0) {
      await query.run(`
        INSERT INTO transactions (user_id, type, amount, balance_after, description)
        VALUES (?, 'AdminAdjust', ?, ?, ?)
      `, [
        userId,
        diff,
        newBalance,
        `T Coin balance adjusted by Administrator (was ₹${oldBalance.toFixed(2)})`
      ]);
    }

    return res.json({ 
      success: true, 
      message: `Successfully updated user T Coin balance to ${newBalance.toFixed(2)}` 
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// --- NEW P2P ENDPOINTS ---

// 1. Submit a withdrawal request
app.post('/api/withdrawals', authMiddleware, async (req, res) => {
  try {
    const { amount, bankAccountId } = req.body;
    const userId = req.user.id;

    const amtNum = Number(amount);
    if (isNaN(amtNum) || amtNum < 200) {
      return res.status(400).json({ error: 'Minimum withdrawal amount is ₹200' });
    }

    loadDb();
    
    // Check if user has active bank details
    const bank = dbData.bank_accounts.find(b => b.id == bankAccountId && b.user_id == userId && b.status === 'Active');
    if (!bank) {
      return res.status(400).json({ error: 'Please select an active bank account' });
    }

    const user = dbData.users.find(u => u.id == userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Verify balance availability (sum up existing pending withdrawals)
    const pendingTotal = dbData.withdrawals
      .filter(w => w.user_id == userId && w.status === 'Pending')
      .reduce((sum, w) => sum + w.amount_pending, 0);

    if (user.bcoin_balance < pendingTotal + amtNum) {
      return res.status(400).json({ error: 'Insufficient balance. You already have pending withdrawals matching your balance.' });
    }

    const newId = ++idTrackers.withdrawals;
    dbData.withdrawals.push({
      id: newId,
      user_id: userId,
      amount: amtNum,
      amount_pending: amtNum,
      status: 'Pending',
      bank_account_id: bankAccountId,
      created_at: new Date().toISOString()
    });
    
    saveDb();

    return res.json({ success: true, message: 'Withdrawal request registered successfully.' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// 2. Buyer submits payment proof
app.post('/api/orders/:orderId/submit-p2p', authMiddleware, async (req, res) => {
  try {
    const { orderId } = req.params;
    const { utr, screenshot } = req.body;

    if (!utr || !screenshot) {
      return res.status(400).json({ error: 'Please provide both UTR number and payment screenshot' });
    }

    loadDb();
    const order = dbData.orders.find(o => o.order_id === orderId && o.user_id == req.user.id);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    // Save screenshot image
    const screenshotPath = saveBase64File(screenshot, 'screenshot');
    if (!screenshotPath) {
      return res.status(400).json({ error: 'Invalid screenshot file upload' });
    }

    // Check timer expiration
    if (order.timer_expiry && new Date() > new Date(order.timer_expiry)) {
      // Auto-expire
      order.status = 'Canceled';
      if (order.withdrawal_id) {
        const w = dbData.withdrawals.find(x => x.id == order.withdrawal_id);
        if (w) {
          w.amount_pending += order.amount;
        }
      }
      saveDb();
      return res.status(400).json({ error: 'Payment window expired (15 minutes time limit exceeded). Order has been canceled.' });
    }

    // Update order status
    order.status = 'Confirming';
    order.utr = utr;
    order.screenshot_path = screenshotPath;
    saveDb();

    // Send push notification to receiver
    const receiver = dbData.users.find(u => u.id == order.receiver_id);
    if (receiver) {
      const buyer = dbData.users.find(u => u.id == order.user_id) || { username: 'A depositor', uid: 'N/A' };
      sendPushNotification(
        receiver,
        "🔔 New Payment Received!",
        `Click to verify ₹${order.amount} payment from depositor (UID: ${buyer.uid})`,
        { orderId: order.order_id, url: `/my?verifyOrderId=${order.order_id}` }
      );
    }

    return res.json({ success: true, message: 'Payment details submitted successfully! Awaiting receiver confirmation.' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// 2b. Register FCM Device Token for notifications
app.post('/api/user/register-fcm', authMiddleware, async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) {
      return res.status(400).json({ error: 'FCM token required' });
    }
    loadDb();
    const user = dbData.users.find(u => u.id == req.user.id);
    if (user) {
      user.fcm_tokens = user.fcm_tokens || [];
      if (!user.fcm_tokens.includes(token)) {
        user.fcm_tokens.push(token);
        saveDb();
      }
    }
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// 3. Receiver fetches matched requests to confirm
app.get('/api/user/p2p-requests', authMiddleware, async (req, res) => {
  try {
    loadDb();
    const list = dbData.orders
      .filter(o => o.receiver_id == req.user.id && o.status === 'Confirming')
      .map(o => {
        const buyer = dbData.users.find(u => u.id == o.user_id) || {};
        return {
          order_id: o.order_id,
          amount: o.amount,
          utr: o.utr,
          screenshot_path: o.screenshot_path,
          created_at: o.created_at,
          timer_expiry: o.timer_expiry,
          status: o.status,
          buyer_username: buyer.username || 'Buyer',
          buyer_uid: buyer.uid || '',
          buyer_mobile: buyer.mobile || ''
        };
      });

    return res.json({ success: true, requests: list });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// 4. Receiver confirms payment (Received)
app.post('/api/orders/:orderId/p2p-receive', authMiddleware, async (req, res) => {
  try {
    const { orderId } = req.params;
    const userId = req.user.id;

    loadDb();
    const order = dbData.orders.find(o => o.order_id === orderId && o.receiver_id == userId);
    if (!order) {
      return res.status(404).json({ error: 'Matched order not found' });
    }

    if (order.status !== 'Confirming') {
      return res.status(400).json({ error: 'Order is not in confirming status' });
    }

    const receiver = dbData.users.find(u => u.id == userId);
    const buyer = dbData.users.find(u => u.id == order.user_id);

    if (receiver.bcoin_balance < order.amount) {
      return res.status(400).json({ error: 'Insufficient balance to confirm this debit.' });
    }

    // Deduct from receiver wallet
    receiver.bcoin_balance = Math.max(0, receiver.bcoin_balance - order.amount);

    // Complete order and credit buyer
    order.status = 'Completed';
    buyer.bcoin_balance += order.quota; // Credit buyer's T-Coin wallet with principal + bonus
    buyer.total_earnings += order.expected_income;
    buyer.today_profit += order.expected_income;

    // Log the principal Deposit transaction for the buyer
    const depositTxId = ++idTrackers.transactions;
    dbData.transactions.push({
      id: depositTxId,
      user_id: buyer.id,
      type: 'Deposit',
      amount: order.amount,
      balance_after: buyer.bcoin_balance - order.expected_income,
      description: `Deposit principal for Order ${order.order_id}`,
      created_at: new Date().toISOString()
    });

    // Log the Interest bonus Commission transaction for the buyer
    const bonusTxId = ++idTrackers.transactions;
    dbData.transactions.push({
      id: bonusTxId,
      user_id: buyer.id,
      type: 'Commission',
      amount: order.expected_income,
      balance_after: buyer.bcoin_balance,
      description: `Interest bonus for Order ${order.order_id}`,
      created_at: new Date().toISOString()
    });

    // Log Withdraw transaction for receiver (sell history)
    const newTxId = ++idTrackers.transactions;
    const bank = dbData.bank_accounts.find(b => b.user_id == userId && b.status === 'Active') || { bank_name: 'Bank', account_number: 'N/A', account_holder: receiver.username };
    const desc = `Bank: ${bank.bank_name}, A/C: ${bank.account_number}, Holder: ${bank.account_holder}, UTR: ${order.utr}, TXID: MWD_${Date.now()}, Note: P2P match withdrawal debit of ₹${order.amount.toFixed(2)}`;
    dbData.transactions.push({
      id: newTxId,
      user_id: userId,
      type: 'Withdraw',
      amount: -order.amount,
      balance_after: receiver.bcoin_balance,
      order_id: order.order_id,
      status: 'Completed',
      description: desc,
      created_at: new Date().toISOString()
    });

    // Check matched withdrawal request
    if (order.withdrawal_id) {
      const w = dbData.withdrawals.find(x => x.id == order.withdrawal_id);
      if (w) {
        if (w.amount_pending <= 0) {
          w.status = 'Completed';
        }
      }
    }

    saveDb();

    // Trigger dynamic commissions for buyer referral network
    try {
      const rates = dbData.settings || { level1_commission: 10, level2_commission: 5, level3_commission: 2 };
      const commissionRates = [
        Number(rates.level1_commission || 0) / 100,
        Number(rates.level2_commission || 0) / 100,
        Number(rates.level3_commission || 0) / 100
      ];
      let currentParentId = buyer.parent_id;

      for (let level = 1; level <= 3; level++) {
        if (!currentParentId) break;
        const parent = dbData.users.find(u => u.id == currentParentId);
        if (!parent) break;

        const rate = commissionRates[level - 1];
        const commAmount = order.amount * rate; // calculated on principal purchase price

        if (commAmount > 0) {
          parent.bcoin_balance += commAmount;
          parent.total_earnings += commAmount;
          parent.today_profit += commAmount;

          const commTxId = ++idTrackers.transactions;
          dbData.transactions.push({
            id: commTxId,
            user_id: parent.id,
            type: 'Commission',
            amount: commAmount,
            balance_after: parent.bcoin_balance,
            description: `Level ${level} Commission of ₹${commAmount.toFixed(2)} from member UID: ${buyer.uid} (Order ID: ${order.order_id})`,
            created_at: new Date().toISOString()
          });
        }
        currentParentId = parent.parent_id;
      }
      saveDb();
    } catch (err) {
      console.error('Failed to distribute referral commission:', err);
    }

    return res.json({ success: true, message: 'Payment confirmed! Funds released and credited to buyer.' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// 5. Receiver raises dispute
app.post('/api/orders/:orderId/p2p-dispute', authMiddleware, async (req, res) => {
  try {
    const { orderId } = req.params;
    const { reason, proof } = req.body; // proof is base64 file of statement

    if (!reason || !proof) {
      return res.status(400).json({ error: 'Please select a reason and upload your proof document' });
    }

    loadDb();
    const order = dbData.orders.find(o => o.order_id === orderId && o.receiver_id == req.user.id);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (order.status !== 'Confirming') {
      return res.status(400).json({ error: 'Cannot dispute this order' });
    }

    // Save proof document
    const proofPath = saveBase64File(proof, 'dispute_proof');
    if (!proofPath) {
      return res.status(400).json({ error: 'Invalid proof file upload' });
    }

    const receiver = dbData.users.find(u => u.id == req.user.id);
    if (!receiver) {
      return res.status(404).json({ error: 'Receiver user not found' });
    }

    if (receiver.bcoin_balance < order.amount) {
      return res.status(400).json({ error: 'Insufficient balance in your T-Coin wallet to raise a dispute.' });
    }

    // Deduct the disputed amount immediately from their T-Coin wallet (to block/freeze it)
    receiver.bcoin_balance = Math.max(0, receiver.bcoin_balance - order.amount);

    // Set order to Disputed
    order.status = 'Disputed';

    // Add dispute record
    const newDisId = ++idTrackers.disputes;
    dbData.disputes.push({
      id: newDisId,
      order_id: orderId,
      raiser_id: req.user.id,
      reason: reason,
      proof_path: proofPath,
      status: 'Pending',
      created_at: new Date().toISOString()
    });

    // Log a temporary Withdraw transaction for receiver showing it as Disputed
    const newTxId = ++idTrackers.transactions;
    const bank = dbData.bank_accounts.find(b => b.user_id == receiver.id && b.status === 'Active') || { bank_name: 'Bank', account_number: 'N/A', account_holder: receiver.username };
    const desc = `Bank: ${bank.bank_name}, A/C: ${bank.account_number}, Holder: ${bank.account_holder}, UTR: ${order.utr || 'N/A'}, TXID: MWD_${Date.now()}, Note: P2P match withdrawal disputed for Order ${order.order_id}`;
    dbData.transactions.push({
      id: newTxId,
      user_id: receiver.id,
      type: 'Withdraw',
      amount: -order.amount,
      balance_after: receiver.bcoin_balance,
      status: 'Disputed',
      order_id: order.order_id,
      description: desc,
      created_at: new Date().toISOString()
    });

    saveDb();

    return res.json({ success: true, message: 'Dispute submitted successfully and sent to admin review.' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// 5b. Receiver raises dispute on auto-approved transaction from history
app.post('/api/orders/:orderId/p2p-dispute-auto', authMiddleware, async (req, res) => {
  try {
    const { orderId } = req.params;
    const { reason, proof } = req.body;

    if (!reason || !proof) {
      return res.status(400).json({ error: 'Please select a reason and upload your proof document' });
    }

    loadDb();
    const order = dbData.orders.find(o => o.order_id === orderId && o.receiver_id == req.user.id);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    // Save proof document
    const proofPath = saveBase64File(proof, 'dispute_proof');
    if (!proofPath) {
      return res.status(400).json({ error: 'Invalid proof file upload' });
    }

    // Set order status to Disputed
    order.status = 'Disputed';

    // Add dispute record
    const newDisId = ++idTrackers.disputes;
    dbData.disputes.push({
      id: newDisId,
      order_id: orderId,
      raiser_id: req.user.id,
      reason: reason,
      proof_path: proofPath,
      status: 'Pending',
      created_at: new Date().toISOString()
    });

    // Update the transaction status to Disputed
    const tx = dbData.transactions.find(t => t.user_id == req.user.id && t.type === 'Withdraw' && t.order_id === orderId);
    if (tx) {
      tx.status = 'Disputed';
    }

    saveDb();

    return res.json({ success: true, message: 'Dispute submitted successfully and sent to admin review.' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// 6. Admin lists disputes
app.get('/api/admin/disputes', adminAuth, async (req, res) => {
  try {
    loadDb();
    const list = dbData.disputes.map(d => {
      const order = dbData.orders.find(o => o.order_id === d.order_id) || {};
      const raiser = dbData.users.find(u => u.id == d.raiser_id) || {};
      const depositor = dbData.users.find(u => u.id == order.user_id) || {};
      
      return {
        id: d.id,
        order_id: d.order_id,
        amount: order.amount,
        utr: order.utr,
        depositor_screenshot: order.screenshot_path,
        reason: d.reason,
        receiver_proof: d.proof_path,
        status: d.status,
        created_at: d.created_at,
        depositor_name: depositor.username || 'Depositor',
        depositor_uid: depositor.uid || '',
        receiver_name: raiser.username || 'Receiver',
        receiver_uid: raiser.uid || ''
      };
    });

    return res.json({ success: true, disputes: list });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// 7. Admin resolves dispute (Approve & Release or Reject & Refund)
app.post('/api/admin/disputes/:disputeId/resolve', adminAuth, async (req, res) => {
  try {
    const { disputeId } = req.params;
    const { action } = req.body; // 'approve' (release to depositor) or 'reject' (cancel order, refund receiver)

    if (action !== 'approve' && action !== 'reject') {
      return res.status(400).json({ error: 'Invalid action. Must be approve or reject' });
    }

    loadDb();
    const dispute = dbData.disputes.find(d => d.id == disputeId);
    if (!dispute) {
      return res.status(404).json({ error: 'Dispute not found' });
    }

    if (dispute.status !== 'Pending') {
      return res.status(400).json({ error: 'Dispute is already resolved' });
    }

    const order = dbData.orders.find(o => o.order_id === dispute.order_id);
    if (!order) {
      return res.status(404).json({ error: 'Associated order not found' });
    }

    const receiver = dbData.users.find(u => u.id == order.receiver_id);
    const buyer = dbData.users.find(u => u.id == order.user_id);

    if (action === 'approve') {
      // Approve: Depositor paid correctly. Release funds.
      order.status = 'Completed';
      dispute.status = 'Resolved_Approved';
      buyer.inr_balance += order.quota; // Credit buyer with plan quota/earnings
      buyer.bcoin_balance += order.amount; // Credit buyer with T-Coin principal balance

      // Update the transaction log that was created during the dispute to success/completed state
      const tx = dbData.transactions.find(t => t.user_id == receiver.id && t.type === 'Withdraw' && t.order_id === order.order_id);
      if (tx) {
        tx.status = 'Completed';
        tx.description += ' (Approved by Admin)';
      } else {
        // Fallback in case dispute was raised without log (e.g. legacy/manually created)
        if (receiver.bcoin_balance >= order.amount) {
          receiver.bcoin_balance -= order.amount;
        }
        const newTxId = ++idTrackers.transactions;
        const bank = dbData.bank_accounts.find(b => b.user_id == receiver.id && b.status === 'Active') || { bank_name: 'Bank', account_number: 'N/A', account_holder: receiver.username };
        const desc = `Bank: ${bank.bank_name}, A/C: ${bank.account_number}, Holder: ${bank.account_holder}, UTR: ${order.utr}, TXID: MWD_${Date.now()}, Note: P2P dispute release withdrawal completed for Order ${order.order_id}`;
        dbData.transactions.push({
          id: newTxId,
          user_id: receiver.id,
          type: 'Withdraw',
          amount: -order.amount,
          balance_after: receiver.bcoin_balance,
          status: 'Completed',
          description: desc,
          created_at: new Date().toISOString()
        });
      }

      // Update matched withdrawal request
      if (order.withdrawal_id) {
        const w = dbData.withdrawals.find(x => x.id == order.withdrawal_id);
        if (w) {
          if (w.amount_pending <= 0) {
            w.status = 'Completed';
          }
        }
      }

      // Distribute referral commissions
      try {
        const rates = dbData.settings || { level1_commission: 10, level2_commission: 5, level3_commission: 2 };
        const commissionRates = [
          Number(rates.level1_commission || 0) / 100,
          Number(rates.level2_commission || 0) / 100,
          Number(rates.level3_commission || 0) / 100
        ];
        let currentParentId = buyer.parent_id;

        for (let level = 1; level <= 3; level++) {
          if (!currentParentId) break;
          const parent = dbData.users.find(u => u.id == currentParentId);
          if (!parent) break;

          const rate = commissionRates[level - 1];
          const commAmount = order.amount * rate;

          if (commAmount > 0) {
            parent.inr_balance += commAmount;
            parent.total_earnings += commAmount;
            parent.today_profit += commAmount;

            const commTxId = ++idTrackers.transactions;
            dbData.transactions.push({
              id: commTxId,
              user_id: parent.id,
              type: 'Commission',
              amount: commAmount,
              balance_after: parent.inr_balance,
              description: `Level ${level} Commission of ₹${commAmount.toFixed(2)} from member UID: ${buyer.uid} (Order ID: ${order.order_id})`,
              created_at: new Date().toISOString()
            });
          }
          currentParentId = parent.parent_id;
        }
      } catch (err) {
        console.error('Referral commission failed:', err);
      }

    } else {
      // Reject: Depositor did NOT pay. Cancel order
      order.status = 'Canceled';
      dispute.status = 'Resolved_Refunded';

      // Refund the receiver since we deducted their T-Coins when they raised the dispute
      receiver.bcoin_balance += order.amount;

      // Find the disputed Withdraw transaction and set its status to 'Canceled'
      const tx = dbData.transactions.find(t => t.user_id == receiver.id && t.type === 'Withdraw' && t.order_id === order.order_id);
      if (tx) {
        tx.status = 'Canceled';
        tx.description += ' (Canceled by Admin)';
      }

      // Restore matched withdrawal request pending balance
      if (order.withdrawal_id) {
        const w = dbData.withdrawals.find(x => x.id == order.withdrawal_id);
        if (w) {
          w.amount_pending += order.amount;
        }
      }
    }

    saveDb();
    return res.json({ success: true, message: `Dispute resolved successfully with action: ${action}` });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Helper checking cron for 15-minute expirations
if (!process.env.VERCEL) {
  const cron15m = setInterval(() => {
    try {
      loadDb();
      let expiredCount = 0;
      let autoApprovedCount = 0;
      const now = new Date();

      dbData.orders.forEach(order => {
        const orderDate = new Date(order.created_at || order.createdAt || (order.timer_expiry ? new Date(order.timer_expiry).getTime() - 900000 : null));
        const hoursPassed = orderDate ? (now.getTime() - orderDate.getTime()) / (1000 * 60 * 60) : 0;

        // Rule 1: Auto-reject if older than 3 hours without admin completion/cancellation
        if (hoursPassed >= 3 && order.status !== 'Completed' && order.status !== 'Canceled') {
          order.status = 'Canceled';
          order.cancel_reason = 'Auto-Reject';
          order.is_auto_rejected = true;
          expiredCount++;
          console.log(`[Auto-Reject 3H] Order ${order.order_id} exceeded 3 hours (${hoursPassed.toFixed(1)}h). Auto-rejected.`);

          if (order.withdrawal_id) {
            const w = dbData.withdrawals.find(x => x.id == order.withdrawal_id);
            if (w) {
              w.amount_pending += order.amount;
            }
          }
        }
        // Rule 2: 15-minute window for Pending / Confirming
        else if (order.timer_expiry && now > new Date(order.timer_expiry)) {
          if (order.status === 'Pending') {
            // Cancel pending orders (no payment submitted)
            order.status = 'Canceled';
            order.cancel_reason = '15m Expired';
            expiredCount++;

            // Refund/restore matched withdrawal request
            if (order.withdrawal_id) {
              const w = dbData.withdrawals.find(x => x.id == order.withdrawal_id);
              if (w) {
                w.amount_pending += order.amount;
              }
            }
          } else if (order.status === 'Confirming') {
            // DO NOT AUTO-APPROVE! Change status to 'Admin Review' for manual Admin verification
            order.status = 'Admin Review';
            order.is_timer_expired = true;
            console.log(`[TimerExpiry] Order ${order.order_id} 15-min window expired. Status set to Admin Review (NO auto-approval).`);
          }
        }
      });

      if (expiredCount > 0 || autoApprovedCount > 0) {
        console.log(`[Auto-Expiry] Cancelled ${expiredCount} expired P2P orders, auto-approved ${autoApprovedCount} confirming orders.`);
        saveDb();
      }
    } catch (err) {
      console.error('Auto-expiry timer error:', err);
    }
  }, 30000); // run every 30 seconds
  cron15m.unref?.();
}

// ─── WATCHPAY PAYMENT GATEWAY WEBHOOKS & RETURN HANDLERS ──────────────────────
const watchpayService = require('./services/watchpayService');

/**
 * 1. WatchPay Deposit Webhook: POST /api/webhooks/watchpay/deposit
 * Strict SHA256 constant-time signature verification + atomic idempotency.
 */
app.post('/api/webhooks/watchpay/deposit', async (req, res) => {
  try {
    const data = req.body && typeof req.body === 'object' ? req.body : {};
    console.log('[WatchPay Deposit Webhook] Received:', JSON.stringify(data));

    const cfg = await watchpayService.getWatchPayConfig();
    if (!cfg.apiSecret || !watchpayService.verifySignature(data, cfg.apiSecret)) {
      console.warn('[WatchPay Deposit Webhook] Invalid signature rejected.');
      return res.status(400).type('text/plain').send('invalid sign');
    }

    const merchantOrderId = data.merchant_order_id || data.ext;
    let order = null;
    const { isMysqlConnected, getPool } = require('./mysql');
    if (isMysqlConnected() && getPool()) {
      try {
        const [rows] = await getPool().query(
          "SELECT * FROM `orders` WHERE order_id = ? LIMIT 1",
          [merchantOrderId]
        );
        if (rows && rows[0]) {
          let extra = {};
          if (rows[0].extra_json) {
            try { extra = typeof rows[0].extra_json === 'string' ? JSON.parse(rows[0].extra_json) : rows[0].extra_json; } catch {}
          }
          order = { ...extra, ...rows[0] };
        }
      } catch (e) {
        console.warn('[WatchPay Webhook] MySQL lookup fallback:', e.message);
      }
    }
    if (!order) {
      loadDb();
      order = (dbData.orders || []).find(
        o => o.merchant_order_id === merchantOrderId || o.order_id === merchantOrderId || (data.platform_order_id && o.platform_order_id === data.platform_order_id)
      );
    }

    if (!order) {
      console.warn(`[WatchPay Deposit Webhook] Order not found: ${merchantOrderId}`);
      return res.status(200).type('text/plain').send('success');
    }

    const statusUpper = String(data.status || '').toUpperCase();
    if (statusUpper === 'SUCCESS' || statusUpper === 'PARTIAL') {
      await orderController.completeWatchPayDeposit(order, data);
    } else if (statusUpper === 'FAILED') {
      await orderController.failWatchPayDeposit(order, data);
    }

    return res.status(200).type('text/plain').send('success');
  } catch (err) {
    console.error('[WatchPay Deposit Webhook] Error:', err);
    return res.status(500).type('text/plain').send('error');
  }
});

// ─── AUTOMATIC WATCHPAY RECONCILIATION POLLER (EVERY 30s) ───────────────────
// Automatically verifies & settles every PENDING WatchPay order even if a
// webhook was missed, delayed, or blocked — zero manual admin intervention.
if (!process.env.VERCEL) {
  let isSyncingWatchPay = false;
  const runWatchPayAutoSync = async () => {
    if (isSyncingWatchPay) return;
    isSyncingWatchPay = true;
    try {
      const cfg = await watchpayService.getWatchPayConfig();
      if (!cfg.enabled || !cfg.apiKey || !cfg.apiSecret) return;

      const { isMysqlConnected, getPool } = require('./mysql');
      let candidates = [];
      if (isMysqlConnected() && getPool()) {
        const [rows] = await getPool().query(`
          SELECT * FROM \`orders\`
          WHERE LOWER(status) IN ('pending', 'confirming', 'processing', 'admin review')
          ORDER BY id DESC
          LIMIT 50
        `);
        candidates = rows.map(r => {
          let extra = {};
          if (r.extra_json) {
            try { extra = typeof r.extra_json === 'string' ? JSON.parse(r.extra_json) : r.extra_json; } catch {}
          }
          return { ...extra, ...r };
        });
      } else {
        loadDb();
        candidates = (dbData.orders || []).filter(o =>
          ['pending', 'confirming', 'processing', 'admin review'].includes(String(o.status || '').toLowerCase())
        );
      }

      const wpPending = candidates.filter(o => {
        const isGw = String(o.gateway || '').toLowerCase() === 'watchpay' ||
          (o.platform_order_id && String(o.platform_order_id).startsWith('ORD_'));
        if (!isGw) return false;
        const createdMs = o.created_at ? new Date(o.created_at).getTime() : Date.now();
        // Check pending WatchPay orders up to 24 hours old
        return (Date.now() - createdMs) <= 24 * 60 * 60 * 1000;
      });

      for (const order of wpPending) {
        const mId = order.merchant_order_id || order.order_id;
        if (!mId) continue;
        try {
          const qRes = await watchpayService.queryDeposit(mId, 5000);
          const st = String(qRes && qRes.status || '').toUpperCase();
          if (st === 'SUCCESS' || st === 'PARTIAL') {
            await orderController.completeWatchPayDeposit(order, qRes);
            console.log(`[WatchPay Auto-Sync] Auto-approved ${mId} (₹${order.amount})`);
          } else if (st === 'FAILED') {
            await orderController.failWatchPayDeposit(order, qRes);
            console.log(`[WatchPay Auto-Sync] Auto-rejected FAILED ${mId}`);
          }
        } catch (qErr) {
          // Silently retry on next 30s tick
        }
      }
    } catch (err) {
      console.warn('[WatchPay Auto-Sync] Loop warning:', err.message);
    } finally {
      isSyncingWatchPay = false;
    }
  };

  // Run once shortly after boot (5s), then every 30s automatically
  const bootTimer = setTimeout(runWatchPayAutoSync, 5000);
  bootTimer.unref?.();
  const wpCron = setInterval(runWatchPayAutoSync, 30000);
  wpCron.unref?.();
}

// ─── AUTO PLAN GENERATOR ────────────────────────────────────────────────────
// Config (admin can toggle via API)
let autoPlanConfig = {
  enabled: true,
  intervalMinutes: 2,
  minTotal: 35,
  maxTotal: 50,
};

// Amount buckets (min, max, incomeRate)
const PLAN_BUCKETS = [
  { min: 200,   max: 500,   rate: 0.10, base: 8 },
  { min: 500,   max: 1000,  rate: 0.10, base: 8 },
  { min: 1000,  max: 5000,  rate: 0.10, base: 8 },
  { min: 5000,  max: 20000, rate: 0.10, base: 8 },
  { min: 20000,  max: 100000, rate: 0.10, base: 8 },
  { min: 100000, max: 200000, rate: 0.10, base: 8 },
];

function randBetween(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

async function runPlanRotation() {
  if (!autoPlanConfig.enabled) return;
  try {
    const all = await query.all('SELECT id FROM products ORDER BY created_at ASC');
    const total = all.length;

    // Delete oldest plans if over maxTotal
    if (total >= autoPlanConfig.maxTotal) {
      const toDelete = total - autoPlanConfig.maxTotal + 3; // delete 3 extra to make room
      for (let i = 0; i < Math.min(toDelete, all.length); i++) {
        await query.run('DELETE FROM products WHERE id = ?', [all[i].id]);
      }
      console.log(`[AutoPlan] Deleted ${toDelete} old plan(s).`);
    }

    // Create 2-3 new plans
    const createCount = randBetween(2, 3);
    for (let i = 0; i < createCount; i++) {
      const bucket = PLAN_BUCKETS[randBetween(0, PLAN_BUCKETS.length - 1)];
      const amount = randBetween(bucket.min, bucket.max);
      const income = amount > 7000 ? Number((amount * 0.15).toFixed(2)) : Math.round((amount * bucket.rate + bucket.base) * 10) / 10;
      const quota  = Number((amount + income).toFixed(2));
      const name   = `Auto-${amount}`;
      await query.run(
        'INSERT INTO products (name, amount, income, quota, color, type, percent) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [name, amount, income, quota, 'blue', 'Bank', '10%+8']
      );
    }
    console.log(`[AutoPlan] Created ${createCount} new plan(s). Total now: ${(await query.all('SELECT id FROM products')).length}`);
  } catch (err) {
    console.error('[AutoPlan] Error during rotation:', err.message);
  }
}

// Admin: get/update auto-plan rotation config
app.get('/api/admin/rotation-config', adminAuth, (req, res) => {
  return res.json({ success: true, config: autoPlanConfig });
});

app.post('/api/admin/rotation-config', adminAuth, (req, res) => {
  const { enabled, intervalMinutes, minTotal, maxTotal } = req.body;
  if (typeof enabled === 'boolean') autoPlanConfig.enabled = enabled;
  if (intervalMinutes > 0) autoPlanConfig.intervalMinutes = Number(intervalMinutes);
  if (minTotal > 0) autoPlanConfig.minTotal = Number(minTotal);
  if (maxTotal > 0) autoPlanConfig.maxTotal = Number(maxTotal);
  return res.json({ success: true, config: autoPlanConfig, message: 'Auto-rotation config updated!' });
});

// --- STARTUP AND DATABASE INIT ---
if (!process.env.VERCEL) {
  (async () => {
    try {
      console.log('Initializing database schemas...');
      await initDb();
      console.log('Database initialized and seeded.');

      // Start auto plan rotation (every 2 minutes)
      setInterval(runPlanRotation, autoPlanConfig.intervalMinutes * 60 * 1000);
      console.log(`[AutoPlan] Auto plan rotation started — every ${autoPlanConfig.intervalMinutes} min, keeping ${autoPlanConfig.minTotal}–${autoPlanConfig.maxTotal} plans.`);

      app.listen(PORT, () => {
        console.log(`Sky Work Backend API running at http://localhost:${PORT}`);
      });
    } catch (err) {
      console.error('Failed to boot application:', err);
      process.exit(1);
    }
  })();
}

module.exports = app;


