require('dotenv').config();

const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const TelegramBot = require('node-telegram-bot-api');
const admin = require('firebase-admin');
const fetch = require('node-fetch');
const crypto = require('crypto');
const { authenticator } = require('otplib');
const qrcode = require('qrcode');

// ─── Config & Setup ─────────────────────────────────────────────
const app = express();
const PORT = process.env.PORT || 3000;
const TOKEN = process.env.TOKEN;
// Long random secret needed to view a TOTP QR code. Unset = setup disabled.
const SETUP_KEY = process.env.SETUP_KEY || '';

const adminChats = [
  { id: process.env.ADMIN_1_CHAT_ID },
  { id: process.env.ADMIN_2_CHAT_ID }
];

const loginAdmins = {
  tsedi: process.env.ADMIN_3_CHAT_ID,
  Amana: process.env.ADMIN_2_CHAT_ID,
  Arafat: process.env.ADMIN_1_CHAT_ID
};

const allowedUsers = [
  process.env.ADMIN_CHAT_ID,
  process.env.ADMIN_1_CHAT_ID,
  process.env.ADMIN_2_CHAT_ID,
  process.env.ADMIN_3_CHAT_ID
].map(Number).filter(Boolean);

const isAllowed = (chatId) => allowedUsers.includes(chatId);

// ─── Small helpers ──────────────────────────────────────────────
function logErr(label, err) {
  console.error(label, err?.message || err);
}

async function safeSendPhoto(chatId, photo, options) {
  try {
    await bot.sendPhoto(chatId, photo, options);
  } catch (err) {
    logErr(`❌ Failed to send photo to ${chatId}:`, err);
    try {
      // Plain text, so a bad Markdown character can't break the fallback too
      await bot.sendMessage(chatId, options.caption || '(message failed to send)');
    } catch (err2) {
      logErr(`❌ Fallback message also failed for ${chatId}:`, err2);
    }
  }
}

// ─── Security helpers ───────────────────────────────────────────
// Only simple strings are allowed in Firebase paths
const isSafeId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);

function safeEqual(a, b) {
  const hash = (v) => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
}

// In-memory limiter: max requests per IP per time window
function rateLimit(max, windowMs) {
  const hits = new Map();
  setInterval(() => hits.clear(), windowMs).unref();
  return (req, res, next) => {
    const count = (hits.get(req.ip) || 0) + 1;
    hits.set(req.ip, count);
    if (count > max) {
      return res.status(429).json({ success: false, message: 'Too many attempts. Try again later.' });
    }
    next();
  };
}

function requireSetupKey(req, res, next) {
  const given = req.get('x-setup-key');
  if (!SETUP_KEY || !given || !safeEqual(given, SETUP_KEY)) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }
  next();
}

const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;

// ─── CORS & body parsing ────────────────────────────────────────
const allowedOrigins = [
  'https://byd-kappa.vercel.app',
  'http://127.0.0.1:5500',
  'http://localhost:5500',
  'http://localhost:3000',
  'http://127.0.0.1:3000'
];

app.set('trust proxy', 1); // Railway sits behind one proxy
app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    callback(new Error('Not allowed by CORS'));
  },
  methods: ['GET', 'POST'],
  credentials: false
}));
app.use(bodyParser.json({ limit: '10kb' }));

// ─── Firebase Setup ────────────────────────────────────────────
try {
  const jsonStr = Buffer.from(process.env.FIREBASE_CONFIG_BASE64, 'base64').toString('utf8');
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(jsonStr)),
    databaseURL: 'https://byd-furniture-36585-default-rtdb.firebaseio.com'
  });
  console.log('✅ Firebase initialized');
} catch (err) {
  console.error('❌ Firebase config error:', err.message);
  process.exit(1);
}

const db = admin.database();

// ─── Telegram Bot Setup ────────────────────────────────────────
const bot = new TelegramBot(TOKEN, { polling: true });
bot.on('polling_error', (err) => logErr('❌ Polling error:', err));

const screenshotSessions = {};

const purchaseStartTime = Date.now();

// ─── Low-stock alerts ───────────────────────────────────────────
const LOCATIONS = {
  suq: { label: '🏪 Suq', field: 'amount_suq' },
  store: { label: '📦 Store', field: 'amount_store' },
  phoenix_suq: { label: '🏪 Phoenix Suq', field: 'amount_phoenix_suq' },
  store_72: { label: '🏬 Store 72', field: 'amount_store_72' }
};

let lowLevels = {};            // e.g. { suq: 3 }. Missing or 0 = alerts off
const lastSeen = new Map();    // product key -> last known product

db.ref('settings/low_stock').on('value', (snap) => { lowLevels = snap.val() || {}; });

// null when the product has no number for this location
function amountAt(product, field) {
  const n = parseInt(product?.[field], 10);
  return Number.isNaN(n) ? null : n;
}

db.ref('products').on('child_added', (snap) => lastSeen.set(snap.key, snap.val()));
db.ref('products').on('child_removed', (snap) => lastSeen.delete(snap.key));

db.ref('products').on('child_changed', async (snap) => {
  const before = lastSeen.get(snap.key);
  const product = snap.val();
  lastSeen.set(snap.key, product);

  // Alert only at the moment an amount drops below the level, not on every later change
  const lines = [];
  for (const [id, { label, field }] of Object.entries(LOCATIONS)) {
    const level = lowLevels[id];
    const was = amountAt(before, field);
    const now = amountAt(product, field);
    if (level && was !== null && now !== null && was >= level && now < level) {
      lines.push(`${label}: ${now} left (level ${level})`);
    }
  }
  if (!lines.length) return;

  const text = `⚠️ Low stock\n${product.name} (code ${product.code})\n${lines.join('\n')}`;
  for (const { id: chatId } of adminChats) {
    try {
      await bot.sendMessage(chatId, text);
    } catch (err) {
      logErr(`❌ Low-stock alert to ${chatId} failed:`, err);
    }
  }
});

// ─── Shared helper: long lists in several messages ──────────────
async function sendLines(chatId, lines) {
  let part = '';
  for (const line of lines) {
    if (part && part.length + line.length > 3500) {
      await bot.sendMessage(chatId, part);
      part = '';
    }
    part += `${line}\n`;
  }
  if (part) await bot.sendMessage(chatId, part);
}

async function notifyAdmins(lines, skipChatId) {
  for (const { id } of adminChats) {
    if (!id || Number(id) === skipChatId) continue;
    try {
      await sendLines(id, lines);
    } catch (err) {
      logErr(`❌ Message to ${id} failed:`, err);
    }
  }
}

// ─── Customer credit (dube) ─────────────────────────────────────
const DUBE_DAYS = Number(process.env.DUBE_DAYS) || 30; // days until a debt is overdue
const DAY_MS = 24 * 60 * 60 * 1000;
const toAmount = (v) => Number(String(v ?? '').replace(/,/g, '').trim()) || 0;
const balance = (d) => Math.round((d.amount - (d.paid || 0)) * 100) / 100;
const shortDate = (ms) => new Date(ms).toLocaleDateString('en-GB', { timeZone: 'Africa/Addis_Ababa' });

// Kept in sync so payment transactions see the real data
db.ref('dube').on('value', () => {});

async function createDebt({ name, amount, dueAt, seller = null }) {
  const counter = await db.ref('settings/dube_counter').transaction(n => (n || 0) + 1);
  const id = `D${counter.snapshot.val()}`;
  await db.ref(`dube/${id}`).set({ name, amount, paid: 0, dueAt, seller, createdAt: Date.now() });
  return id;
}

async function openDebts() {
  const all = (await db.ref('dube').once('value')).val() || {};
  return Object.entries(all)
    .map(([id, d]) => ({ id, ...d }))
    .filter(d => balance(d) > 0)
    .sort((a, b) => a.dueAt - b.dueAt);
}

function debtLine(d) {
  const late = Math.floor((Date.now() - d.dueAt) / DAY_MS);
  const status = Date.now() > d.dueAt ? `🔴 overdue ${late} day(s)` : `due ${shortDate(d.dueAt)}`;
  return `${d.id} | ${d.name} | ${balance(d)} Birr | ${status}`;
}

// Add a debt for each new sale that has dube. The start time is saved in the
// database, so sales made while the server is offline are still picked up.
async function watchSalesForDube() {
  const start = (await db.ref('settings/dube_start').transaction(t => t || Date.now())).snapshot.val();
  db.ref('purchases').on('child_added', async (snap) => {
    try {
      const sale = snap.val();
      const amount = toAmount(sale?.dube);
      const soldAt = new Date(sale?.date).getTime();
      if (amount <= 0 || !(soldAt >= start)) return;

      // Claim the sale first, so a restart can't add it twice
      const claim = await db.ref(`dube_imported/${snap.key}`).transaction(v => (v ? undefined : true));
      if (!claim.committed) return;

      await createDebt({
        name: sale.customerName || 'Unknown',
        amount,
        dueAt: soldAt + DUBE_DAYS * DAY_MS,
        seller: sale.nameofseller || null
      });
    } catch (err) {
      logErr('❌ Failed to record dube:', err);
    }
  });
}
watchSalesForDube().catch(err => logErr('❌ Dube watcher failed:', err));

// Once a day, from 9:00 Addis Ababa time, remind admins about overdue debts
async function sendDubeReminders() {
  const local = new Date(Date.now() + 3 * 60 * 60 * 1000); // UTC+3
  if (local.getUTCHours() < 9) return;
  const today = local.toISOString().slice(0, 10);
  const claim = await db.ref('settings/dube_last_reminder').transaction(d => (d === today ? undefined : today));
  if (!claim.committed) return;

  const late = (await openDebts()).filter(d => Date.now() > d.dueAt);
  if (!late.length) return;
  const total = late.reduce((sum, d) => sum + balance(d), 0);
  await notifyAdmins([`⏰ Overdue dube: ${late.length} debt(s), ${total} Birr`, ...late.map(debtLine)]);
}
setInterval(() => sendDubeReminders().catch(err => logErr('❌ Reminder failed:', err)), 30 * 60 * 1000);

// ─── Stock count ────────────────────────────────────────────────
const countSessions = {};

// Each line is "code quantity". A code sent again replaces the earlier number.
async function handleCount(msg, chatId, session) {
  if (!msg.text) return bot.sendMessage(chatId, '❌ Send: code quantity');
  const products = [...lastSeen.values()];
  const replies = [];

  for (const line of msg.text.split('\n').map(l => l.trim()).filter(Boolean)) {
    const match = line.match(/^(\S+)\s+(\d+)$/);
    if (!match) { replies.push(`❌ "${line}" (use: code quantity)`); continue; }
    const [, code, qty] = match;
    const product = products.find(p => String(p.code ?? '').trim() === code);
    if (!product) { replies.push(`❌ No product with code ${code}`); continue; }

    session.items[code] = {
      name: product.name || 'Unnamed',
      counted: Number(qty),
      // System number at the moment of counting
      system: amountAt(product, LOCATIONS[session.location].field) || 0
    };
    replies.push(`✔️ ${code} ${product.name}: ${qty}`);
  }
  if (replies.length) await sendLines(chatId, replies);
}

async function finishCount(msg, chatId) {
  const session = countSessions[chatId];
  if (!session) return bot.sendMessage(chatId, 'ℹ️ No count in progress. Start with /count suq');
  const counted = Object.entries(session.items);
  if (!counted.length) return bot.sendMessage(chatId, '❌ Nothing counted yet. Send: code quantity');

  const { label, field } = LOCATIONS[session.location];
  const diffs = counted
    .filter(([, i]) => i.counted !== i.system)
    .map(([code, i]) => {
      const diff = i.counted - i.system;
      return `${code} ${i.name}: system ${i.system}, counted ${i.counted} (${diff > 0 ? '+' : ''}${diff})`;
    });
  const missed = [...lastSeen.values()]
    .filter(p => amountAt(p, field) > 0 && !session.items[String(p.code ?? '').trim()])
    .map(p => `${p.code} ${p.name}: system ${amountAt(p, field)}`);

  await db.ref('stock_counts').push({
    location: session.location, items: session.items, by: chatId, finishedAt: Date.now()
  });
  delete countSessions[chatId];

  const report = [
    `📋 Stock count: ${label}`,
    `Counted: ${counted.length} | Different: ${diffs.length} | Not counted: ${missed.length}`,
    ...(diffs.length ? ['', 'DIFFERENCES', ...diffs] : ['', '✅ All counted items match.']),
    ...(missed.length ? ['', 'NOT COUNTED (system shows stock)', ...missed] : []),
    '', `By: ${msg.from.first_name || chatId}`
  ];
  await sendLines(chatId, report);
  await notifyAdmins(report, chatId);
}

// ─── Forward payment screenshots of new purchases ───────────────
db.ref('purchases').on('child_added', async (snapshot) => {
  const purchase = snapshot.val();
  if (!purchase || new Date(purchase.date).getTime() < purchaseStartTime) return;

  const { customerName, screenshotIds = [] } = purchase;
  if (!screenshotIds.length) return;

  // Give the frontend time to finish saving
  await new Promise(resolve => setTimeout(resolve, 1300));

  for (const { id: chatId } of adminChats) {
    for (const ssId of screenshotIds) {
      try {
        const ssData = (await db.ref(`Screenshot_id/${ssId}`).once('value')).val();
        if (ssData?.image?.startsWith('AgA')) {
          await safeSendPhoto(chatId, ssData.image, {
            caption: `🧾 Payment Screenshot (ID: ${ssId})\n👤 *${customerName}*\n📅 ${ssData.date || 'Unknown'}`,
            parse_mode: 'Markdown'
          });
        }
      } catch (err) {
        logErr(`❌ Failed to send screenshot ${ssId}:`, err);
      }
    }
  }
});

// ─── Login code endpoints ───────────────────────────────────────
app.post('/send-code', rateLimit(5, 10 * 60 * 1000), async (req, res) => {
  const { botCode, adminName } = req.body;
  if (!isSafeId(botCode) || !adminName) {
    return res.status(400).json({ success: false, error: 'Missing or invalid botCode or adminName.' });
  }
  if (!Object.prototype.hasOwnProperty.call(loginAdmins, adminName) || !loginAdmins[adminName]) {
    return res.status(400).json({ success: false, error: 'Invalid admin selected.' });
  }

  try {
    const code = crypto.randomInt(100000, 1000000).toString();
    await db.ref(`verification_codes/${botCode}`).set({
      codes: [code],
      sentAt: Date.now(),
      attempts: 0
    });
    await bot.sendMessage(
      loginAdmins[adminName],
      `🔐 Login Attempt\nBot Code: ${botCode}\nYour Verification Code: ${code}\nExpires in 5 minutes. If this wasn't you, ignore it.`
    );
    res.json({ success: true });
  } catch (err) {
    logErr('❌ Error in /send-code:', err);
    res.status(500).json({ success: false, error: 'Failed to send messages.' });
  }
});

app.post('/verify-code', rateLimit(10, 10 * 60 * 1000), async (req, res) => {
  const { botCode, verificationCode } = req.body;
  if (!isSafeId(botCode) || typeof verificationCode !== 'string') {
    return res.status(400).json({ success: false, message: 'Missing botCode or verificationCode.' });
  }

  try {
    const ref = db.ref(`verification_codes/${botCode}`);
    let success = false;

    // Transaction: attempts are counted safely and a code works only once
    await ref.transaction((data) => {
      success = false;
      if (!data) return data;
      if (!data.codes || Date.now() - data.sentAt > CODE_TTL_MS) return null;
      if (data.codes.some(c => safeEqual(c, verificationCode))) {
        success = true;
        return null;
      }
      const attempts = (data.attempts || 0) + 1;
      return attempts >= MAX_CODE_ATTEMPTS ? null : { ...data, attempts };
    });

    res.json(success ? { success } : { success, message: 'Invalid or expired code' });
  } catch (err) {
    logErr('❌ Error in /verify-code:', err);
    res.status(500).json({ success: false, message: 'Internal server error.' });
  }
});

// ─── TOTP endpoints ─────────────────────────────────────────────
app.get('/totp/send-setup', rateLimit(5, 15 * 60 * 1000), requireSetupKey, async (req, res) => {
  const adminId = req.query.admin;
  if (!isSafeId(adminId)) return res.status(400).json({ success: false, message: 'Invalid admin' });

  try {
    const ref = db.ref(`admin_secrets/${adminId}`);
    const data = (await ref.once('value')).val();

    if (data?.setupComplete) {
      return res.status(409).json({ success: false, message: 'Already set up' });
    }

    let secret = data?.secret;
    if (!secret) {
      secret = authenticator.generateSecret();
      await ref.set({ secret, setupComplete: false, setupTime: Date.now() });
    }

    const qrImage = await qrcode.toDataURL(authenticator.keyuri(adminId, 'BYD-Furniture', secret));
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, qrImage });
  } catch (err) {
    logErr('❌ Error in /totp/send-setup:', err);
    res.status(500).json({ success: false });
  }
});

app.post('/totp/verify', rateLimit(10, 15 * 60 * 1000), async (req, res) => {
  const { adminId, code } = req.body;
  if (!isSafeId(adminId) || typeof code !== 'string' || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ success: false, message: 'Invalid request' });
  }

  try {
    const ref = db.ref(`admin_secrets/${adminId}`);
    const data = (await ref.once('value')).val();

    if (!data?.secret || !authenticator.check(code, data.secret)) {
      return res.status(403).json({ success: false, message: 'Invalid code' });
    }

    // Block reuse of the same code, even by two requests at once
    const used = await ref.child('lastUsedCode').transaction(last => (last === code ? undefined : code));
    if (!used.committed) {
      return res.status(403).json({ success: false, message: 'Code already used' });
    }

    await ref.update({ setupComplete: true, lastUsedAt: Date.now() });
    res.json({ success: true });
  } catch (err) {
    logErr('❌ Error in /totp/verify:', err);
    res.status(500).json({ success: false });
  }
});

// ─── Telegram image proxy (streams, so the bot token stays private) ──
app.get('/telegram-image/:fileId', async (req, res) => {
  try {
    const file = await bot.getFile(req.params.fileId);
    const response = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${file.file_path}`);
    if (!response.ok) return res.status(404).send('Image not found');

    res.set('Content-Type', /\.png$/i.test(file.file_path) ? 'image/png' : 'image/jpeg');
    res.set('Cache-Control', 'public, max-age=86400');
    response.body.on('error', () => res.destroy());
    response.body.pipe(res);
  } catch (err) {
    // Not logging the error itself: fetch errors can contain the token URL
    console.error('❌ Image proxy failed for fileId:', req.params.fileId);
    res.status(404).send('Image not found');
  }
});

// ─── Commands ───────────────────────────────────────────────────
// Every command goes through this permission check
function command(regex, handler) {
  bot.onText(regex, async (msg) => {
    if (!isAllowed(msg.chat.id)) {
      console.log(`❌ Unauthorized user: ${msg.chat.id}`);
      return;
    }
    try {
      await handler(msg, msg.chat.id);
    } catch (err) {
      logErr(`❌ Command ${regex} failed:`, err);
      bot.sendMessage(msg.chat.id, '❌ Something went wrong. Try again.').catch(() => {});
    }
  });
}

command(/\/start/, async (msg, chatId) => {
  const firstName = msg.from.first_name || 'there';
  await db.ref('users/' + chatId).set({ firstName, chatId, joinedAt: Date.now() });
  await bot.sendMessage(chatId, `👋 Hello ${firstName}!\nYou're now connected to the bot.`);
});

command(/\/screenshot/, async (msg, chatId) => {
  delete countSessions[chatId];
  screenshotSessions[chatId] = { step: 'awaiting_id' };
  await bot.sendMessage(chatId, '📷 Please send the 4-digit Screenshot ID:');
});

command(/\/cancel/, async (msg, chatId) => {
  const active = Boolean(screenshotSessions[chatId] || countSessions[chatId]);
  delete screenshotSessions[chatId];
  delete countSessions[chatId];
  await bot.sendMessage(chatId, active ? '❌ Operation cancelled.' : 'ℹ️ No active operation to cancel.');
});

command(/^\/setlow\b/, async (msg, chatId) => {
  const [, id, level] = msg.text.trim().split(/\s+/);
  if (!Object.prototype.hasOwnProperty.call(LOCATIONS, id || '') || !/^\d+$/.test(level || '')) {
    const current = Object.entries(LOCATIONS)
      .map(([key, { label }]) => `${label} (${key}): ${lowLevels[key] || 'off'}`);
    return bot.sendMessage(chatId,
      ['Current levels:', ...current, '', 'To change one: /setlow suq 3', 'Use 0 to turn it off.'].join('\n'));
  }
  await db.ref(`settings/low_stock/${id}`).set(Number(level));
  await bot.sendMessage(chatId, `✅ ${LOCATIONS[id].label} level set to ${Number(level) || 'off'}.`);
});

command(/^\/lowstock\b/, async (msg, chatId) => {
  const lines = [];
  for (const product of lastSeen.values()) {
    for (const [id, { label, field }] of Object.entries(LOCATIONS)) {
      const now = amountAt(product, field);
      if (lowLevels[id] && now !== null && now < lowLevels[id]) {
        lines.push(`${product.code} ${product.name} | ${label}: ${now}`);
      }
    }
  }
  if (!lines.length) return bot.sendMessage(chatId, '✅ Nothing is below its level.');
  // Telegram limits message length, so send in groups
  for (let i = 0; i < lines.length; i += 30) {
    await bot.sendMessage(chatId, lines.slice(i, i + 30).join('\n').slice(0, 4000));
  }
});

command(/^\/count\b/, async (msg, chatId) => {
  const location = msg.text.trim().split(/\s+/)[1];
  if (!Object.prototype.hasOwnProperty.call(LOCATIONS, location || '')) {
    return bot.sendMessage(chatId, `Choose a location:\n${Object.keys(LOCATIONS).map(k => `/count ${k}`).join('\n')}`);
  }
  delete screenshotSessions[chatId];
  countSessions[chatId] = { location, items: {} };
  await bot.sendMessage(chatId,
    `📋 Counting ${LOCATIONS[location].label}\nSend: code quantity (one per line)\nWhen finished: /done`);
});

command(/^\/done\b/, finishCount);

command(/^\/dube\b/, async (msg, chatId) => {
  const debts = await openDebts();
  if (!debts.length) return bot.sendMessage(chatId, '✅ No unpaid dube.');
  const total = debts.reduce((sum, d) => sum + balance(d), 0);
  await sendLines(chatId, [`💳 Unpaid dube: ${total} Birr`, ...debts.map(debtLine)]);
});

command(/^\/addcredit\b/, async (msg, chatId) => {
  // /addcredit Name, amount, days(optional)
  const [name, amountText, daysText] = msg.text.replace(/^\/addcredit(@\w+)?/, '').split(',').map(s => s.trim());
  const amount = Number(amountText);
  const days = daysText ? Number(daysText) : DUBE_DAYS;
  if (!name || !(amount > 0) || !Number.isInteger(days) || days < 0) {
    return bot.sendMessage(chatId, 'Use: /addcredit Name, amount, days\nExample: /addcredit Abebe, 5000, 15');
  }
  const id = await createDebt({ name, amount, dueAt: Date.now() + days * DAY_MS });
  await bot.sendMessage(chatId, `✅ ${id}: ${name} owes ${amount} Birr`);
});

command(/^\/pay\b/, async (msg, chatId) => {
  const [, rawId = '', amountText] = msg.text.trim().split(/\s+/);
  const id = rawId.toUpperCase();
  const amount = Number(amountText);
  if (!/^D\d+$/.test(id) || !(amount > 0)) {
    return bot.sendMessage(chatId, 'Use: /pay ID amount\nExample: /pay D12 2000');
  }
  const ref = db.ref(`dube/${id}`);
  if (!(await ref.once('value')).exists()) return bot.sendMessage(chatId, `❌ ${id} not found.`);

  const result = await ref.transaction((d) => {
    if (!d) return d;
    if (amount > balance(d)) return; // abort: more than what is owed
    const payments = [...(d.payments || []), { amount, at: Date.now(), by: chatId }];
    return { ...d, paid: (d.paid || 0) + amount, payments };
  });
  const debt = result.snapshot.val();
  if (!result.committed) return bot.sendMessage(chatId, `❌ ${debt.name} owes only ${balance(debt)} Birr.`);
  const left = balance(debt);
  await bot.sendMessage(chatId, left > 0
    ? `✅ ${debt.name} paid ${amount} Birr. Remaining: ${left} Birr`
    : `🎉 ${debt.name} paid ${amount} Birr. Fully paid.`);
});

command(/^\/due\b/, async (msg, chatId) => {
  const [, rawId = '', daysText = ''] = msg.text.trim().split(/\s+/);
  const id = rawId.toUpperCase();
  if (!/^D\d+$/.test(id) || !/^\d+$/.test(daysText)) {
    return bot.sendMessage(chatId, 'Use: /due ID days\nExample: /due D12 7');
  }
  const ref = db.ref(`dube/${id}`);
  if (!(await ref.once('value')).exists()) return bot.sendMessage(chatId, `❌ ${id} not found.`);
  const dueAt = Date.now() + Number(daysText) * DAY_MS;
  await ref.update({ dueAt });
  await bot.sendMessage(chatId, `✅ ${id} is now due ${shortDate(dueAt)}.`);
});

command(/\/help/, async (msg, chatId) => {
  await bot.sendMessage(chatId, [
    '📖 Bot Commands Guide', '',
    '/start - Connect to the bot',
    '/screenshot - Upload payment screenshot',
    '/cancel - Cancel current operation',
    '/setlow - View or set low-stock levels',
    '/lowstock - List items below their level', '',
    '📋 Stock count',
    '/count suq - Start counting (also store, phoenix_suq, store_72)',
    'then send: code quantity',
    '/done - Show differences', '',
    '💳 Dube',
    '/dube - List unpaid and overdue debts',
    '/addcredit Name, amount, days - Add a debt',
    '/pay D12 2000 - Record a payment',
    '/due D12 7 - Set due date to 7 days from today'
  ].join('\n'));
});

// ─── Text / photo replies ───────────────────────────────────────
async function handleScreenshot(msg, chatId, session) {
  if (session.step === 'awaiting_id') {
    const id = msg.text?.trim();
    if (!/^\d{4}$/.test(id || '')) return bot.sendMessage(chatId, '❌ Screenshot ID must be exactly 4 digits. Try again.');
    if ((await db.ref(`Screenshot_id/${id}`).once('value')).exists()) {
      return bot.sendMessage(chatId, `❌ Screenshot ID ${id} is already taken. Try a different one:`);
    }
    session.screenshotId = id;
    session.step = 'awaiting_photo';
    return bot.sendMessage(chatId, `✅ Screenshot ID set to ${id}\n📤 Now send the screenshot photo:`);
  }

  if (!msg.photo) return bot.sendMessage(chatId, '❌ Please send a valid photo.');
  await db.ref(`Screenshot_id/${session.screenshotId}`).set({
    image: msg.photo[msg.photo.length - 1].file_id,
    date: new Date().toISOString()
  });
  delete screenshotSessions[chatId];
  return bot.sendMessage(chatId, `✅ Screenshot saved under ID ${session.screenshotId}`);
}

bot.on('message', async (msg) => {
  const chatId = msg.chat.id;
  if (!isAllowed(chatId) || msg.text?.startsWith('/')) return;

  const counting = countSessions[chatId];
  const session = counting || screenshotSessions[chatId];
  if (!session) return;

  try {
    await (counting ? handleCount : handleScreenshot)(msg, chatId, session);
  } catch (err) {
    logErr('❌ Message flow failed:', err);
    bot.sendMessage(chatId, '❌ Something went wrong. Try again or /cancel.').catch(() => {});
  }
});

// ─── Start Server ──────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`🚀 Server running at http://localhost:${PORT}`);
});