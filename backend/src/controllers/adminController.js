const jwt = require('jsonwebtoken');
const { query } = require('../db');
const { getPool, isMysqlConnected } = require('../mysql');

// ── Real-Time Data Helpers (Direct MySQL when connected, zero stale JSON reads) ──
const COMPLETED_STATUSES = new Set(['completed', 'success', 'partial']);
const PENDING_STATUSES = new Set(['pending', 'confirming', 'admin review', 'processing']);
const FAILED_STATUSES = new Set(['canceled', 'cancelled', 'failed', 'rejected']);

function normStatus(s) {
  return String(s || '').trim().toLowerCase();
}

function toDateKey(val) {
  if (!val) return '';
  if (val instanceof Date && !isNaN(val.getTime())) {
    return val.toISOString().split('T')[0];
  }
  const str = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
  const d = new Date(str);
  return isNaN(d.getTime()) ? '' : d.toISOString().split('T')[0];
}

function parseExtra(row) {
  if (!row || !row.extra_json) return row;
  try {
    const extra = typeof row.extra_json === 'string' ? JSON.parse(row.extra_json) : row.extra_json;
    if (extra && typeof extra === 'object') {
      return { ...extra, ...row };
    }
  } catch {}
  return row;
}

async function fetchLiveDataset() {
  const start = Date.now();
  if (isMysqlConnected()) {
    const pool = getPool();
    if (pool) {
      const [[orders], [txns], [users], [products]] = await Promise.all([
        pool.query('SELECT * FROM `orders` ORDER BY id DESC'),
        pool.query('SELECT * FROM `transactions` ORDER BY id DESC'),
        pool.query('SELECT * FROM `users` ORDER BY id DESC'),
        pool.query('SELECT * FROM `products` ORDER BY id ASC')
      ]);
      return {
        source: 'mysql',
        queryMs: Date.now() - start,
        orders: orders.map(parseExtra),
        txns: txns.map(parseExtra),
        users: users.map(parseExtra),
        products
      };
    }
  }

  const [orders, txns, users, products] = await Promise.all([
    query.all('SELECT * FROM orders ORDER BY id DESC'),
    query.all('SELECT * FROM transactions ORDER BY id DESC'),
    query.all('SELECT * FROM users ORDER BY id DESC'),
    query.all('SELECT * FROM products ORDER BY id ASC')
  ]);
  return {
    source: 'local',
    queryMs: Date.now() - start,
    orders: orders || [],
    txns: txns || [],
    users: users || [],
    products: products || []
  };
}

exports.adminLogin = async (req, res) => {
  const { username, password } = req.body;

  const { loadDb, dbData } = require('../db');
  loadDb();
  dbData.admin = dbData.admin || {
    username: process.env.ADMIN_USER || 'admin',
    password: process.env.ADMIN_PASS || 'demo123456'
  };

  const expectedUser = dbData.admin.username;
  const expectedPass = dbData.admin.password;

  if (username === expectedUser && password === expectedPass) {
    const token = jwt.sign(
      { username, role: 'admin' },
      process.env.JWT_SECRET || 'SkyWork_secret_jwt_key',
      { expiresIn: '24h' }
    );
    return res.status(200).json({
      success: true,
      message: 'Admin login successful',
      token
    });
  } else {
    return res.status(401).json({
      success: false,
      error: 'Invalid administrator username or password.'
    });
  }
};

exports.changeAdminPassword = async (req, res) => {
  try {
    const { currentPassword, newPassword, confirmPassword } = req.body;

    if (!currentPassword || !newPassword || !confirmPassword) {
      return res.status(400).json({ error: 'Please fill current password, new password and confirm password.' });
    }
    if (newPassword !== confirmPassword) {
      return res.status(400).json({ error: 'New password and confirm password do not match.' });
    }
    if (newPassword.length < 5) {
      return res.status(400).json({ error: 'New password must be at least 5 characters long.' });
    }

    const { loadDb, dbData, saveDb } = require('../db');
    loadDb();
    dbData.admin = dbData.admin || {
      username: process.env.ADMIN_USER || 'admin',
      password: process.env.ADMIN_PASS || 'demo123456'
    };

    if (currentPassword !== dbData.admin.password) {
      return res.status(400).json({ error: 'Current password is incorrect.' });
    }

    dbData.admin.password = newPassword;
    saveDb();

    return res.status(200).json({
      success: true,
      message: 'Administrator password updated successfully! Please use your new password for future logins.'
    });
  } catch (error) {
    console.error('Error changing admin password:', error);
    return res.status(500).json({ error: 'Internal server error while updating administrator password.' });
  }
};

exports.getDashboardStats = async (req, res) => {
  try {
    const data = await fetchLiveDataset();
    const { orders, txns, users, products } = data;

    let totalDeposits = 0;
    let watchpayVolume = 0;
    let p2pVolume = 0;
    let completedOrders = 0;
    let pendingOrders = 0;
    let canceledOrders = 0;

    const completedList = [];
    const depositsByDay = new Map();
    const withdrawalsByDay = new Map();

    for (const o of orders) {
      const st = normStatus(o.status);
      const amt = Number(o.actual_amount > 0 ? o.actual_amount : o.amount) || 0;
      const dKey = toDateKey(o.created_at);

      if (COMPLETED_STATUSES.has(st)) {
        totalDeposits += amt;
        completedOrders++;
        completedList.push(o);
        if (String(o.gateway || '').toLowerCase() === 'watchpay') watchpayVolume += amt;
        else p2pVolume += amt;
        if (dKey) depositsByDay.set(dKey, (depositsByDay.get(dKey) || 0) + amt);
      } else if (PENDING_STATUSES.has(st)) {
        pendingOrders++;
      } else if (FAILED_STATUSES.has(st)) {
        canceledOrders++;
      }
    }

    let totalWithdrawals = 0;
    for (const t of txns) {
      if (String(t.type || '').toLowerCase() === 'withdraw' && Number(t.amount) < 0) {
        const amt = Math.abs(Number(t.amount) || 0);
        totalWithdrawals += amt;
        const dKey = toDateKey(t.created_at);
        if (dKey) withdrawalsByDay.set(dKey, (withdrawalsByDay.get(dKey) || 0) + amt);
      }
    }

    const activePlansBreakdown = (products || []).map(p => {
      let count = 0;
      let totalValue = 0;
      for (const o of completedList) {
        if (Math.abs((Number(o.amount) || 0) - (Number(p.amount) || 0)) < 0.01) {
          count++;
          totalValue += Number(o.amount) || 0;
        }
      }
      return { id: p.id, name: p.name, amount: p.amount, type: p.type, count, totalValue };
    });

    const chartData = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dateString = d.toISOString().split('T')[0];
      const label = d.toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
      chartData.push({
        date: label,
        deposits: Number((depositsByDay.get(dateString) || 0).toFixed(2)),
        withdrawals: Number((withdrawalsByDay.get(dateString) || 0).toFixed(2))
      });
    }

    return res.status(200).json({
      success: true,
      source: data.source,
      queryMs: data.queryMs,
      stats: {
        totalUsers: users.length,
        totalVolume: totalDeposits,
        totalDeposits,
        watchpayVolume,
        p2pVolume,
        totalWithdrawals,
        netCashflow: totalDeposits - totalWithdrawals,
        totalActivePlans: totalDeposits,
        pendingOrders,
        completedOrders,
        canceledOrders,
        activePlansBreakdown,
        chartData
      }
    });
  } catch (error) {
    console.error('Error fetching admin dashboard statistics:', error);
    return res.status(500).json({ error: 'Internal server error while building statistics.' });
  }
};

exports.getUsersList = async (req, res) => {
  try {
    const start = Date.now();
    let users = [];
    let withdrawals = [];
    let bankAccounts = [];
    let source = 'local';

    if (isMysqlConnected() && getPool()) {
      source = 'mysql';
      const pool = getPool();
      const [uRes, wRes, bRes] = await Promise.all([
        pool.query('SELECT * FROM `users` ORDER BY id DESC'),
        pool.query("SELECT user_id, amount FROM `transactions` WHERE LOWER(type) = 'withdraw' AND amount < 0"),
        pool.query('SELECT * FROM `bank_accounts`')
      ]);
      users = uRes[0].map(parseExtra);
      withdrawals = wRes[0];
      bankAccounts = bRes[0].map(parseExtra);
    } else {
      const [uRes, wRes, bRes] = await Promise.all([
        query.all('SELECT id, uid, username, mobile, inr_balance, bcoin_balance, total_earnings, today_profit, is_blocked, is_red_flagged, created_at FROM users ORDER BY id DESC'),
        query.all('SELECT user_id, amount FROM transactions WHERE type = "Withdraw"'),
        query.all('SELECT * FROM bank_accounts')
      ]);
      users = uRes || [];
      withdrawals = wRes || [];
      bankAccounts = bRes || [];
    }

    const withdrawalMap = new Map();
    for (const w of withdrawals) {
      const uid = String(w.user_id);
      withdrawalMap.set(uid, (withdrawalMap.get(uid) || 0) + Math.abs(Number(w.amount) || 0));
    }

    const bankMap = new Map();
    for (const acc of bankAccounts) {
      const uid = String(acc.user_id);
      if (acc.status === 'Active' || !bankMap.has(uid)) {
        bankMap.set(uid, {
          bank_name: acc.bank_name,
          account_holder: acc.account_holder,
          account_number: acc.account_number,
          ifsc_code: acc.ifsc_code,
          upi_id: acc.upi_id
        });
      }
    }

    const sanitized = users.map(u => {
      const uid = String(u.id);
      return {
        id: u.id,
        uid: u.uid,
        username: u.username,
        mobile: u.mobile,
        inr_balance: Number(u.inr_balance || 0),
        bcoin_balance: Number(u.bcoin_balance || 0),
        total_earnings: Number(u.total_earnings || 0),
        today_profit: Number(u.today_profit || 0),
        is_blocked: Boolean(u.is_blocked),
        is_red_flagged: Boolean(u.is_red_flagged),
        account_type: String(u.account_type || 'normal').toLowerCase() === 'vip' ? 'vip' : 'normal',
        created_at: u.created_at,
        total_withdrawals: Number((withdrawalMap.get(uid) || 0).toFixed(2)),
        bank_details: bankMap.get(uid) || null
      };
    });

    return res.status(200).json({
      success: true,
      source,
      queryMs: Date.now() - start,
      users: sanitized
    });
  } catch (error) {
    console.error('Error fetching user list:', error);
    return res.status(500).json({ error: 'Internal server error while loading users directory.' });
  }
};

exports.toggleUserBlock = async (req, res) => {
  try {
    const { id } = req.params;
    const { loadDb, dbData, saveDb } = require('../db');
    loadDb();
    const user = dbData.users.find(u => u.id == id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const newBlockedState = !user.is_blocked;
    user.is_blocked = newBlockedState;
    saveDb();

    await query.run('UPDATE users SET is_blocked = ? WHERE id = ?', [newBlockedState ? 1 : 0, id]);

    return res.status(200).json({
      success: true,
      is_blocked: newBlockedState,
      message: newBlockedState ? `User UID ${user.uid} (${user.mobile}) has been BLOCKED by admin.` : `User UID ${user.uid} (${user.mobile}) has been UNBLOCKED.`
    });
  } catch (error) {
    console.error('Error toggling user block status:', error);
    return res.status(500).json({ error: 'Internal server error while updating user block status.' });
  }
};

exports.toggleUserRedFlag = async (req, res) => {
  try {
    const { id } = req.params;
    const { loadDb, dbData, saveDb } = require('../db');
    loadDb();
    const user = dbData.users.find(u => u.id == id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    let newFlagState = !Boolean(user.is_red_flagged);
    // Persist IMMEDIATELY in MySQL (read current state from MySQL first when connected)
    if (isMysqlConnected() && getPool()) {
      const pool = getPool();
      const [[row]] = await pool.query('SELECT * FROM `users` WHERE id = ?', [id]);
      if (row) {
        const parsedRow = parseExtra(row);
        newFlagState = !Boolean(parsedRow.is_red_flagged);
      }
      user.is_red_flagged = newFlagState;
      saveDb();
      try {
        await pool.query(
          "UPDATE `users` SET extra_json = JSON_SET(COALESCE(extra_json, JSON_OBJECT()), '$.is_red_flagged', CAST(? AS JSON)) WHERE id = ?",
          [newFlagState ? 'true' : 'false', id]
        );
      } catch (e) {
        console.warn('[RedFlag] JSON_SET fallback:', e.message);
        try {
          const [[eRow]] = await pool.query('SELECT extra_json FROM `users` WHERE id = ?', [id]);
          let extra = {};
          if (eRow && eRow.extra_json) {
            extra = typeof eRow.extra_json === 'string' ? JSON.parse(eRow.extra_json) : eRow.extra_json;
          }
          extra.is_red_flagged = newFlagState;
          await pool.query('UPDATE `users` SET extra_json = ? WHERE id = ?', [JSON.stringify(extra), id]);
        } catch (e2) {
          console.error('[RedFlag] MySQL update failed:', e2.message);
        }
      }
      try {
        await pool.query('UPDATE `users` SET is_red_flagged = ? WHERE id = ?', [newFlagState ? 1 : 0, id]);
      } catch {}
    } else {
      user.is_red_flagged = newFlagState;
      saveDb();
      try {
        await query.run('UPDATE users SET is_red_flagged = ? WHERE id = ?', [newFlagState ? 1 : 0, id]);
      } catch {}
    }

    return res.status(200).json({
      success: true,
      is_red_flagged: newFlagState,
      message: newFlagState
        ? `Red Flag ON for UID ${user.uid} (${user.mobile}): account details hidden from P2P payments.`
        : `Red Flag OFF for UID ${user.uid} (${user.mobile}): eligible for P2P payments again.`
    });
  } catch (error) {
    console.error('Error toggling user red flag status:', error);
    return res.status(500).json({ error: 'Internal server error while updating Red Flag status.' });
  }
};

exports.toggleUserAccountType = async (req, res) => {
  try {
    const { id } = req.params;
    const { loadDb, dbData, saveDb } = require('../db');
    loadDb();
    const user = dbData.users.find(u => u.id == id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    let currentType = String(user.account_type || 'normal').toLowerCase();
    if (isMysqlConnected() && getPool()) {
      const [[row]] = await getPool().query('SELECT extra_json FROM `users` WHERE id = ?', [id]);
      if (row && row.extra_json) {
        try {
          const ex = typeof row.extra_json === 'string' ? JSON.parse(row.extra_json) : row.extra_json;
          if (ex && ex.account_type) currentType = String(ex.account_type).toLowerCase();
        } catch {}
      }
    }

    const nextType = (req.body && req.body.account_type)
      ? (String(req.body.account_type).toLowerCase() === 'vip' ? 'vip' : 'normal')
      : (currentType === 'vip' ? 'normal' : 'vip');

    user.account_type = nextType;
    saveDb();

    if (isMysqlConnected() && getPool()) {
      const pool = getPool();
      try {
        await pool.query(
          "UPDATE `users` SET extra_json = JSON_SET(COALESCE(extra_json, JSON_OBJECT()), '$.account_type', ?) WHERE id = ?",
          [nextType, id]
        );
      } catch (e) {
        const [[eRow]] = await pool.query('SELECT extra_json FROM `users` WHERE id = ?', [id]);
        let extra = {};
        if (eRow && eRow.extra_json) {
          extra = typeof eRow.extra_json === 'string' ? JSON.parse(eRow.extra_json) : eRow.extra_json;
        }
        extra.account_type = nextType;
        await pool.query('UPDATE `users` SET extra_json = ? WHERE id = ?', [JSON.stringify(extra), id]);
      }
    }

    return res.status(200).json({
      success: true,
      account_type: nextType,
      message: `Account type updated to ${nextType === 'vip' ? 'VIP' : 'Normal'} for UID ${user.uid}.`
    });
  } catch (error) {
    console.error('Error toggling account type:', error);
    return res.status(500).json({ error: 'Internal server error while updating account type.' });
  }
};

exports.getReportsData = async (req, res) => {
  try {
    const data = await fetchLiveDataset();
    const { orders: allOrders, txns: allTxns, users: allUsers, source, queryMs } = data;

    const type = String(req.query.type || 'monthly').toLowerCase();
    const requestedDate = req.query.date || new Date().toISOString().split('T')[0];
    const requestedMonth = req.query.month || (req.query.date ? req.query.date.substring(0, 7) : new Date().toISOString().substring(0, 7));

    // O(1) user lookup map
    const userMap = new Map();
    for (const u of allUsers) {
      userMap.set(String(u.id), {
        uid: u.uid || 'N/A',
        mobile: u.mobile || 'N/A',
        username: u.username || 'User'
      });
    }

    // Build chronological deposit sequence (1st = FTD, 2+ = Recurring) across ALL completed statuses
    const allCompletedSorted = allOrders
      .filter(o => COMPLETED_STATUSES.has(normStatus(o.status)))
      .sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0));

    const userOrderCount = new Map();
    const orderMetaMap = new Map();
    for (const o of allCompletedSorted) {
      const uId = String(o.user_id || '');
      const seq = (userOrderCount.get(uId) || 0) + 1;
      userOrderCount.set(uId, seq);
      orderMetaMap.set(String(o.id || o.order_id), { sequence: seq, isRecurring: seq > 1 });
    }

    // Period filter predicate
    const inPeriod = (dateKey) => {
      if (type === 'all') return true;
      if (!dateKey) return false;
      if (type === 'daily') return dateKey === requestedDate;
      if (type === 'weekly') {
        const anchor = new Date(requestedDate);
        const start = new Date(anchor);
        start.setDate(anchor.getDate() - 6);
        const sKey = start.toISOString().split('T')[0];
        return dateKey >= sKey && dateKey <= requestedDate;
      }
      return dateKey.startsWith(requestedMonth);
    };

    const periodCompleted = [];
    const periodWithdrawals = [];
    const periodUsers = [];
    const dayMap = new Map();

    const ensureDay = (dKey) => {
      if (!dayMap.has(dKey)) {
        dayMap.set(dKey, {
          date: dKey,
          deposits: 0,
          watchpayDeposits: 0,
          p2pDeposits: 0,
          depositCount: 0,
          pendingCount: 0,
          failedCount: 0,
          recurringDeposits: 0,
          recurringDepositCount: 0,
          depositors: new Set(),
          recurringUsers: new Set(),
          withdrawals: 0,
          withdrawalCount: 0,
          newUsers: 0
        });
      }
      return dayMap.get(dKey);
    };

    let totalDeposits = 0;
    let watchpayDeposits = 0;
    let watchpayCount = 0;
    let p2pDeposits = 0;
    let p2pCount = 0;
    let pendingCount = 0;
    let pendingVolume = 0;
    let failedCount = 0;
    let failedVolume = 0;
    let recurringDeposits = 0;
    let recurringDepositCount = 0;
    let ftdDeposits = 0;
    let ftdDepositCount = 0;

    const depositorsSet = new Set();
    const recurringUsersSet = new Set();
    const userTotalsMap = new Map();

    const slabs = [
      { key: 'under_1k', label: '₹100 – ₹999', count: 0, volume: 0 },
      { key: '1k_5k', label: '₹1,000 – ₹4,999', count: 0, volume: 0 },
      { key: '5k_20k', label: '₹5,000 – ₹19,999', count: 0, volume: 0 },
      { key: '20k_plus', label: '₹20,000+', count: 0, volume: 0 }
    ];

    for (const o of allOrders) {
      const dKey = toDateKey(o.created_at);
      if (!inPeriod(dKey)) continue;

      const st = normStatus(o.status);
      const amt = Number(o.actual_amount > 0 ? o.actual_amount : o.amount) || 0;
      const day = dKey ? ensureDay(dKey) : null;

      if (COMPLETED_STATUSES.has(st)) {
        totalDeposits += amt;
        periodCompleted.push(o);
        const isWp = String(o.gateway || '').toLowerCase() === 'watchpay';
        if (isWp) {
          watchpayDeposits += amt;
          watchpayCount++;
          if (day) day.watchpayDeposits += amt;
        } else {
          p2pDeposits += amt;
          p2pCount++;
          if (day) day.p2pDeposits += amt;
        }

        const uId = String(o.user_id || '');
        const meta = orderMetaMap.get(String(o.id || o.order_id)) || { sequence: 1, isRecurring: false };
        depositorsSet.add(uId);

        if (meta.isRecurring) {
          recurringDeposits += amt;
          recurringDepositCount++;
          recurringUsersSet.add(uId);
          if (day) {
            day.recurringDeposits += amt;
            day.recurringDepositCount++;
            day.recurringUsers.add(uId);
          }
        } else {
          ftdDeposits += amt;
          ftdDepositCount++;
        }

        if (day) {
          day.deposits += amt;
          day.depositCount++;
          day.depositors.add(uId);
        }

        // Leaderboard accumulation
        const cur = userTotalsMap.get(uId) || { user_id: uId, orders: 0, volume: 0 };
        cur.orders++;
        cur.volume += amt;
        userTotalsMap.set(uId, cur);

        // Slab distribution
        if (amt < 1000) { slabs[0].count++; slabs[0].volume += amt; }
        else if (amt < 5000) { slabs[1].count++; slabs[1].volume += amt; }
        else if (amt < 20000) { slabs[2].count++; slabs[2].volume += amt; }
        else { slabs[3].count++; slabs[3].volume += amt; }
      } else if (PENDING_STATUSES.has(st)) {
        pendingCount++;
        pendingVolume += amt;
        if (day) day.pendingCount++;
      } else if (FAILED_STATUSES.has(st)) {
        failedCount++;
        failedVolume += amt;
        if (day) day.failedCount++;
      }
    }

    let totalWithdrawals = 0;
    let withdrawalCount = 0;
    for (const t of allTxns) {
      if (String(t.type || '').toLowerCase() !== 'withdraw' || Number(t.amount) >= 0) continue;
      const dKey = toDateKey(t.created_at);
      if (!inPeriod(dKey)) continue;
      const amt = Math.abs(Number(t.amount) || 0);
      totalWithdrawals += amt;
      withdrawalCount++;
      periodWithdrawals.push(t);
      if (dKey) {
        const day = ensureDay(dKey);
        day.withdrawals += amt;
        day.withdrawalCount++;
      }
    }

    let newUsersCount = 0;
    for (const u of allUsers) {
      const dKey = toDateKey(u.created_at);
      if (!inPeriod(dKey)) continue;
      newUsersCount++;
      periodUsers.push(u);
      if (dKey) ensureDay(dKey).newUsers++;
    }

    const depositCount = periodCompleted.length;
    const uniqueDepositors = depositorsSet.size;
    const uniqueRecurringUsers = recurringUsersSet.size;
    const avgOrderValue = depositCount > 0 ? Number((totalDeposits / depositCount).toFixed(2)) : 0;
    const recurringDepositPct = totalDeposits > 0 ? Number(((recurringDeposits / totalDeposits) * 100).toFixed(1)) : 0;
    const ftdDepositPct = totalDeposits > 0 ? Number(((ftdDeposits / totalDeposits) * 100).toFixed(1)) : 0;
    const retentionRate = uniqueDepositors > 0 ? Number(((uniqueRecurringUsers / uniqueDepositors) * 100).toFixed(1)) : 0;
    const netCashflow = Number((totalDeposits - totalWithdrawals).toFixed(2));

    const dailyBreakdown = Array.from(dayMap.values())
      .sort((a, b) => b.date.localeCompare(a.date))
      .map(d => ({
        date: d.date,
        day: new Date(d.date).toLocaleDateString('en-US', { weekday: 'short' }),
        deposits: Number(d.deposits.toFixed(2)),
        watchpayDeposits: Number(d.watchpayDeposits.toFixed(2)),
        p2pDeposits: Number(d.p2pDeposits.toFixed(2)),
        depositCount: d.depositCount,
        pendingCount: d.pendingCount,
        failedCount: d.failedCount,
        recurringDeposits: Number(d.recurringDeposits.toFixed(2)),
        recurringDepositCount: d.recurringDepositCount,
        recurringDepositPct: d.deposits > 0 ? Number(((d.recurringDeposits / d.deposits) * 100).toFixed(1)) : 0,
        retentionRate: d.depositors.size > 0 ? Number(((d.recurringUsers.size / d.depositors.size) * 100).toFixed(1)) : 0,
        withdrawals: Number(d.withdrawals.toFixed(2)),
        withdrawalCount: d.withdrawalCount,
        netCashflow: Number((d.deposits - d.withdrawals).toFixed(2)),
        newUsers: d.newUsers
      }));

    const topDepositors = Array.from(userTotalsMap.values())
      .sort((a, b) => b.volume - a.volume)
      .slice(0, 10)
      .map(row => {
        const u = userMap.get(row.user_id) || { uid: 'N/A', mobile: 'N/A', username: 'User' };
        return {
          user_id: row.user_id,
          uid: u.uid,
          mobile: u.mobile,
          username: u.username,
          orders: row.orders,
          volume: Number(row.volume.toFixed(2))
        };
      });

    const drilldownDeposits = periodCompleted.slice(0, 200).map(o => {
      const u = userMap.get(String(o.user_id)) || { uid: 'N/A', mobile: 'N/A' };
      const meta = orderMetaMap.get(String(o.id || o.order_id)) || { sequence: 1, isRecurring: false };
      return {
        id: o.id,
        order_id: o.order_id || o.merchant_order_id,
        user_uid: u.uid,
        user_mobile: u.mobile,
        amount: Number(o.actual_amount > 0 ? o.actual_amount : o.amount) || 0,
        gateway: String(o.gateway || 'p2p').toUpperCase(),
        utr: o.utr || 'N/A',
        status: o.status,
        is_recurring: meta.isRecurring,
        created_at: o.created_at
      };
    });

    const drilldownWithdrawals = periodWithdrawals.slice(0, 200).map(t => {
      const u = userMap.get(String(t.user_id)) || { uid: 'N/A', mobile: 'N/A' };
      return {
        id: t.id,
        user_uid: u.uid,
        user_mobile: u.mobile,
        amount: Math.abs(Number(t.amount) || 0),
        description: t.description || 'Withdrawal Debit',
        created_at: t.created_at
      };
    });

    const drilldownUsers = periodUsers.slice(0, 200).map(u => ({
      id: u.id,
      uid: u.uid,
      mobile: u.mobile,
      username: u.username || 'User',
      bcoin_balance: Number(u.bcoin_balance || 0),
      created_at: u.created_at
    }));

    return res.status(200).json({
      success: true,
      source,
      queryMs,
      type,
      date: requestedDate,
      month: requestedMonth,
      summary: {
        totalDeposits: Number(totalDeposits.toFixed(2)),
        depositCount,
        avgOrderValue,
        watchpayDeposits: Number(watchpayDeposits.toFixed(2)),
        watchpayCount,
        p2pDeposits: Number(p2pDeposits.toFixed(2)),
        p2pCount,
        pendingCount,
        pendingVolume: Number(pendingVolume.toFixed(2)),
        failedCount,
        failedVolume: Number(failedVolume.toFixed(2)),
        recurringDeposits: Number(recurringDeposits.toFixed(2)),
        recurringDepositCount,
        recurringDepositPct,
        ftdDeposits: Number(ftdDeposits.toFixed(2)),
        ftdDepositCount,
        ftdDepositPct,
        uniqueDepositors,
        uniqueRecurringUsers,
        retentionRate,
        totalWithdrawals: Number(totalWithdrawals.toFixed(2)),
        withdrawalCount,
        netCashflow,
        newUsersCount
      },
      slabs,
      topDepositors,
      dailyBreakdown,
      drilldown: {
        deposits: drilldownDeposits,
        withdrawals: drilldownWithdrawals,
        newUsers: drilldownUsers
      }
    });
  } catch (error) {
    console.error('Error generating reports:', error);
    return res.status(500).json({ error: 'Internal server error while building financial reports.' });
  }
};
