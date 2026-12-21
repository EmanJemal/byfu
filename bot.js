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

function formatDate(value) {
  const d = new Date(value);
  return isNaN(d.getTime()) ? 'N/A' : d.toLocaleString();
}

async function safeSendPhoto(chatId, photo, options) {
  try {
    if (photo) {
      await bot.sendPhoto(chatId, photo, options);
    } else {
      await bot.sendMessage(chatId, options.caption || '', { parse_mode: options.parse_mode });
    }
  } catch (err) {
    logErr(`❌ Failed to send photo/message to ${chatId}:`, err);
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

const userStates = {};
const editSessions = {};
const addProductSessions = {};
const screenshotSessions = {};
const phoenixFillSessions = {};

const purchaseStartTime = Date.now();

const LOCATION_LABELS = {
  suq: '🏪 Suq',
  store: '📦 Store',
  phoenix_suq: '🏪 Phoenix Suq',
  store_72: '🏬 Store 72'
};

const LOCATION_FIELD = {
  suq: 'amount_suq',
  store: 'amount_store',
  phoenix_suq: 'amount_phoenix_suq',
  store_72: 'amount_store_72'
};

const CODE_TYPES = {
  '00': '🛋️ Sofas', '02': '🍽️ Dining Tables', '03': '🪑 Chairs',
  '04': '🪞 Center Tables', '05': '🛏️ Beds', '06': '🚗 Gari',
  '07': '☕ Coffee Tables', '08': '🖼️ Photo Frames', '09': '📚 Mentafs',
  '10': '💡 Mabrat', '20': '🛋️ Consoles', '30': '📺 TV Stands',
  '40': '🎭 Ababa Maskemecha', '50': '🛏️ Ferash', '60': '🛋️ Fur',
  '70': '🖥 Desks', '80': '🛏 Bedside', '90': '🛏 Comforts'
};

async function getProducts() {
  return (await db.ref('products').once('value')).val() || {};
}

// Returns the product using this code, or null if the code is free
async function findProductByCode(code, ignoreKey = null) {
  const wanted = String(code).trim();
  for (const [key, product] of Object.entries(await getProducts())) {
    if (key !== ignoreKey && String(product?.code ?? '').trim() === wanted) {
      return { key, ...product };
    }
  }
  return null;
}

const productButtons = (code) => ({
  inline_keyboard: [[
    { text: '✏️ Edit Product', callback_data: `admin_edit_${code}` },
    { text: '🗑️ Add Product', callback_data: `admin_add_product_${code}` }
  ]]
});

// ─── Listen for new purchases ───────────────────────────────────
db.ref('purchases').on('child_added', async (snapshot) => {
  const purchase = snapshot.val();
  const key = snapshot.key;
  if (!purchase || new Date(purchase.date).getTime() < purchaseStartTime) return;

  const {
    customerName, date, screenshotIds = [], products = [],
    dube, nameofseller, overallQabd
  } = purchase;

  const mobilebankamt =
    purchase.mobilebankamt ?? purchase.mobileBankAmount ?? purchase.mobileBankAmt ?? 0;

  for (const { id: chatId } of adminChats) {
    for (const p of products) {
      try {
        // Give the frontend time to push the stock update
        await new Promise(resolve => setTimeout(resolve, 1300));
        const product = (await db.ref(`products/${p.id}`).once('value')).val();
        if (!product) continue;

        const qty = parseInt(p.qty) || 0;
        const field = LOCATION_FIELD[(p.choice || '').toLowerCase()] || 'amount_store';
        const remaining = parseInt(product[field]) || 0;

        let caption = `🛒 *✅✅✅✅✅ አዲስ ሽያጭ*\n`;
        caption += `ስም: *${customerName}*\n`;
        caption += `የእቃ ስም: *${p.name}* (${p.choice})\n`;
        caption += `ብዛት: *${qty}*\n`;
        caption += `አጠቃላይ ዱቤ: *${dube || 0} Birr*\n`;
        caption += `አጠቃላይ ዋጋ: *${p.price}* Birr\n`;
        caption += `የሻጭ ስም: ${nameofseller}\n`;
        caption += `በ Mobile Bank የገባ: ${mobilebankamt} ብር\n`;
        if (overallQabd) caption += `💵 Qabd: *${overallQabd}* Birr\n`;
        caption += `${p.choice} የቀር : *${remaining}*\n`;
        caption += `📅 ${formatDate(date)}`;

        const photo = product.image?.startsWith('AgA') ? product.image : null;
        await safeSendPhoto(chatId, photo, { caption, parse_mode: 'Markdown' });
      } catch (err) {
        logErr(`❌ Failed to process purchase item ${p?.id}:`, err);
      }
    }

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

  console.log(`✅ Notified admins about new purchase: ${key}`);
});

// ─── Listen for product changes ─────────────────────────────────
db.ref('products').on('child_changed', async (snapshot) => {
  const product = snapshot.val();
  if (!product) return;
  if (!Object.values(LOCATION_FIELD).some(f => f in product)) return;

  let caption = `📦 *✅ እቃ ብዛት ተስተካክሏል*\n`;
  caption += `የእቃ ስም: *${product.name}*\n`;
  caption += `🏬 Store: *${parseInt(product.amount_store) || 0}*\n`;
  caption += `🏪 Suq: *${parseInt(product.amount_suq) || 0}*\n`;
  caption += `🏪 Phoenix Suq: *${parseInt(product.amount_phoenix_suq) || 0}*\n`;
  caption += `🏬 Store 72: *${parseInt(product.amount_store_72) || 0}*\n`;
  caption += `📅 ${formatDate(Date.now())}`;

  const photo = product.image?.startsWith('AgA') ? product.image : null;
  for (const { id: chatId } of adminChats) {
    await safeSendPhoto(chatId, photo, { caption, parse_mode: 'Markdown' });
  }
  console.log(`✅ Notified admins about amount change: ${snapshot.key}`);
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

function clearSessions(chatId) {
  let cleared = false;
  for (const store of [userStates, editSessions, addProductSessions, screenshotSessions, phoenixFillSessions]) {
    if (store[chatId]) {
      delete store[chatId];
      cleared = true;
    }
  }
  return cleared;
}

command(/\/start/, async (msg, chatId) => {
  const firstName = msg.from.first_name || 'there';
  await db.ref('users/' + chatId).set({ firstName, chatId, joinedAt: Date.now() });
  await bot.sendMessage(chatId, `👋 Hello ${firstName}!\nYou're now connected to the bot.`);
});

command(/\/store/, async (msg, chatId) => {
  clearSessions(chatId);
  userStates[chatId] = { step: 'awaiting_image', data: {} };
  await bot.sendMessage(chatId, '📸 Photo ላክ');
});

command(/\/screenshot/, async (msg, chatId) => {
  clearSessions(chatId);
  screenshotSessions[chatId] = { step: 'awaiting_id' };
  await bot.sendMessage(chatId, '📷 Please send the 4-digit Screenshot ID:');
});

command(/\/edit/, async (msg, chatId) => {
  clearSessions(chatId);
  editSessions[chatId] = { step: 'awaiting_code', data: {}, key: null };
  await bot.sendMessage(chatId, '🔎 product code አስገቡ.');
});

command(/\/cancel/, async (msg, chatId) => {
  await bot.sendMessage(chatId, clearSessions(chatId)
    ? '❌ Operation cancelled.'
    : 'ℹ️ No active operation to cancel.');
});

function productText(p) {
  return [
    `🛋️ ${p.name || 'Unnamed Product'}`,
    `📦 Code: ${p.code}`,
    `💰 የተገዛበት ዋጋ: ${p.cost || 'N/A'}`,
    `💵 የሚሸጥበት ዋጋ: ${p.selling || 'N/A'}`,
    `🏢 Store: ${p.amount_store || 0}`,
    `🛍️ Suq: ${p.amount_suq || 0}`,
    `🏪 Phoenix Suq: ${p.amount_phoenix_suq || 0}`,
    `🏬 Store 72: ${p.amount_store_72 || 0}`
  ].join('\n');
}

async function sendProducts(chatId, list) {
  for (const p of list) {
    const text = productText(p);
    const reply_markup = productButtons(p.code);
    try {
      if (p.image) await bot.sendPhoto(chatId, p.image, { caption: text, reply_markup });
      else await bot.sendMessage(chatId, text, { reply_markup });
    } catch (err) {
      logErr(`❌ Failed to send product ${p.code}:`, err);
      await bot.sendMessage(chatId, `${text}\n⚠️ Bad image`, { reply_markup }).catch(() => {});
    }
  }
}

command(/\/list/, async (msg, chatId) => {
  const list = Object.values(await getProducts())
    .sort((a, b) => parseInt(a.code) - parseInt(b.code));
  if (!list.length) return bot.sendMessage(chatId, '📦 No products found.');
  await sendProducts(chatId, list);
});

function groupByPrefix(products) {
  const grouped = {};
  for (const p of Object.values(products)) {
    if (!p.code || p.code.length < 2) continue;
    (grouped[p.code.substring(0, 2)] ||= []).push(p);
  }
  return grouped;
}

command(/\/specific/, async (msg, chatId) => {
  const grouped = groupByPrefix(await getProducts());
  const keyboard = Object.keys(CODE_TYPES).sort()
    .filter(prefix => grouped[prefix])
    .map(prefix => [{ text: `List All ${CODE_TYPES[prefix]}`, callback_data: `list_prefix_${prefix}` }]);
  if (!keyboard.length) return bot.sendMessage(chatId, '📦 No products found.');
  await bot.sendMessage(chatId, '📂 Choose a product category:', {
    reply_markup: { inline_keyboard: keyboard }
  });
});

command(/\/byorder/, async (msg, chatId) => {
  const grouped = groupByPrefix(await getProducts());
  for (const prefix of Object.keys(CODE_TYPES).sort()) {
    if (!grouped[prefix]) continue;
    const codes = grouped[prefix].map(p => p.code).join('\n');
    await bot.sendMessage(chatId, `<b>${CODE_TYPES[prefix]}</b>\n<code>${codes}</code>`, { parse_mode: 'HTML' });
  }
});

command(/\/help/, async (msg, chatId) => {
  await bot.sendMessage(chatId, [
    '📖 Bot Commands Guide', '',
    '/start - Connect to the bot',
    '/store - Add a new product',
    '/edit - Edit an existing product',
    '/list - View all products',
    '/specific - View products by category',
    '/byorder - View product codes by category',
    '/screenshot - Upload payment screenshot',
    '/fill_phoenix_stock - Fill missing Phoenix stock',
    '/cancel - Cancel current operation'
  ].join('\n'));
});

function phoenixCaption(session) {
  const p = session.list[session.index];
  return `📦 Product ${session.index + 1}/${session.list.length}\n\n🛋️ ${p.name}\n🔢 Code: ${p.code}\n\n🏪 Enter Phoenix stock amount:`;
}

async function askPhoenix(chatId, session, prefix = '') {
  const p = session.list[session.index];
  const photo = typeof p.image === 'string' && p.image.startsWith('AgA') ? p.image : null;
  await safeSendPhoto(chatId, photo, { caption: prefix + phoenixCaption(session) });
}

command(/\/fill_phoenix_stock/, async (msg, chatId) => {
  const list = Object.entries(await getProducts())
    .filter(([, p]) => p.amount_phoenix_suq === undefined || p.amount_phoenix_suq === '' || isNaN(p.amount_phoenix_suq))
    .map(([key, p]) => ({ key, ...p }));
  if (!list.length) return bot.sendMessage(chatId, '✅ All products already have Phoenix stock.');

  clearSessions(chatId);
  phoenixFillSessions[chatId] = { list, index: 0 };
  await askPhoenix(chatId, phoenixFillSessions[chatId]);
});

// ─── Button presses ─────────────────────────────────────────────
const TRANSFERS = {
  transfer_suq_to_store: ['suq', 'store'],
  transfer_store_to_suq: ['store', 'suq'],
  transfer_store72_to_store: ['store_72', 'store'],
  transfer_store_to_store72: ['store', 'store_72']
};

async function handleCallback(chatId, data) {
  if (data.startsWith('list_prefix_')) {
    const prefix = data.replace('list_prefix_', '');
    const list = Object.values(await getProducts()).filter(p => p.code?.startsWith(prefix));
    if (!list.length) return bot.sendMessage(chatId, '🚫 No products found for this category.');
    return sendProducts(chatId, list);
  }

  if (data.startsWith('admin_edit_')) {
    const found = await findProductByCode(data.replace('admin_edit_', ''));
    if (!found) return bot.sendMessage(chatId, '❌ Product not found.');
    const { key, ...product } = found;
    clearSessions(chatId);
    editSessions[chatId] = { key, data: product, step: 'menu' };
    return sendEditMenu(chatId, product);
  }

  if (data.startsWith('admin_add_product_')) {
    const found = await findProductByCode(data.replace('admin_add_product_', ''));
    if (!found) return bot.sendMessage(chatId, '❌ Product not found.');
    const { key, ...product } = found;
    clearSessions(chatId);
    addProductSessions[chatId] = { key, data: product, step: 'choose_location' };
    return bot.sendMessage(chatId, '📍 Where did the new items go?', {
      reply_markup: {
        inline_keyboard: [
          [{ text: '🏪 Suq', callback_data: 'add_to_suq' }, { text: '📦 Store', callback_data: 'add_to_store' }],
          [{ text: '🏪 Phoenix Suq', callback_data: 'add_to_phoenix_suq' }, { text: '🏬 Store 72', callback_data: 'add_to_store_72' }],
          [{ text: '🔁 Transfer', callback_data: 'transfer_stock' }]
        ]
      }
    });
  }

  const session = addProductSessions[chatId];
  if (!session) return;

  if (data === 'transfer_stock') {
    session.step = 'awaiting_transfer_direction';
    return bot.sendMessage(chatId, '🔁 Transfer from which location?', {
      reply_markup: {
        inline_keyboard: [
          [{ text: '🏪 Suq ➡️ 📦 Store', callback_data: 'transfer_suq_to_store' }, { text: '📦 Store ➡️ 🏪 Suq', callback_data: 'transfer_store_to_suq' }],
          [{ text: '🏬 Store 72 ➡️ 📦 Store', callback_data: 'transfer_store72_to_store' }, { text: '📦 Store ➡️ 🏬 Store 72', callback_data: 'transfer_store_to_store72' }]
        ]
      }
    });
  }

  if (data.startsWith('add_to_')) {
    const location = data.replace('add_to_', '');
    if (!LOCATION_FIELD[location]) return;
    session.location = location;
    session.step = 'awaiting_add_amount';
    return bot.sendMessage(chatId, `➕ How many items were added to ${LOCATION_LABELS[location]}?`);
  }

  if (TRANSFERS[data]) {
    const [from, to] = TRANSFERS[data];
    session.transfer = { from, to };
    session.step = 'awaiting_transfer_amount';
    return bot.sendMessage(chatId, `🔁 How many items do you want to transfer from ${LOCATION_LABELS[from]} to ${LOCATION_LABELS[to]}?`);
  }
}

bot.on('callback_query', async (query) => {
  bot.answerCallbackQuery(query.id).catch(() => {});
  const chatId = query.message?.chat.id;
  if (!isAllowed(chatId)) return;
  try {
    await handleCallback(chatId, query.data);
  } catch (err) {
    logErr('❌ Button failed:', err);
    bot.sendMessage(chatId, '❌ Something went wrong. Try again.').catch(() => {});
  }
});

// ─── Text / photo replies ───────────────────────────────────────
function sendEditMenu(chatId, product) {
  const menu = [
    '✏️ መቀየር የምትፈልጉትን ቁጥር ምርጥ:', '',
    `1) ስም: ${product.name}`,
    `2) Code: ${product.code}`,
    `3) የተገዛበት ዋጋ: ${product.cost || 'N/A'}`,
    `4) የሚሸጥበት ዋጋ: ${product.selling || 'N/A'}`,
    `5) Store ያለ ፈሬ: ${product.amount_store || 'N/A'}`,
    `6) Suq ያለ ፈሬ: ${product.amount_suq || 'N/A'}`,
    `7) Phoenix Suq ያለ ፈሬ: ${product.amount_phoenix_suq || 'N/A'}`,
    `8) Store 72 ያለ ፈሬ: ${product.amount_store_72 || 'N/A'}`,
    '9) 🖼️ Image',
    '10) ✅ Finish Editing'
  ].join('\n');
  return safeSendPhoto(chatId, product.image, { caption: menu });
}

const EDIT_FIELDS = {
  '1': ['name', '✏️ Enter new name:'],
  '2': ['code', '✏️ Enter new code:'],
  '3': ['cost', '✏️ Enter new cost price:'],
  '4': ['selling', '✏️ Enter new selling price:'],
  '5': ['amount_store', '✏️ Enter new store amount:'],
  '6': ['amount_suq', '✏️ Enter new suq amount:'],
  '7': ['amount_phoenix_suq', '✏️ Enter new Phoenix Suq amount:'],
  '8': ['amount_store_72', '✏️ Enter new Store 72 amount:'],
  '9': ['image', '📸 Send new photo:']
};

const isWholeNumber = (text) => /^\d+$/.test(text);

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

async function handlePhoenix(msg, chatId, session) {
  const text = msg.text?.trim() || '';
  if (!isWholeNumber(text)) return bot.sendMessage(chatId, '❌ Please enter a valid number.');

  const current = session.list[session.index];
  await db.ref(`products/${current.key}`).update({ amount_phoenix_suq: Number(text) });
  session.index++;

  if (session.index >= session.list.length) {
    delete phoenixFillSessions[chatId];
    return bot.sendMessage(chatId, '🎉 Done! All Phoenix stock updated.');
  }
  return askPhoenix(chatId, session, `✅ Updated ${current.name}\n\n`);
}

async function handleStock(msg, chatId, session) {
  if (!['awaiting_add_amount', 'awaiting_transfer_amount'].includes(session.step)) return;

  const text = msg.text?.trim() || '';
  const amount = Number(text);
  if (!isWholeNumber(text) || amount <= 0) {
    return bot.sendMessage(chatId, '❌ Please enter a valid number greater than 0.');
  }

  const ref = db.ref(`products/${session.key}`);
  const product = (await ref.once('value')).val();
  if (!product) {
    delete addProductSessions[chatId];
    return bot.sendMessage(chatId, '❌ Product not found.');
  }

  if (session.step === 'awaiting_transfer_amount') {
    const { from, to } = session.transfer;
    const fromAmount = parseInt(product[LOCATION_FIELD[from]]) || 0;
    if (fromAmount < amount) {
      return bot.sendMessage(chatId, `🚫 Not enough items in ${LOCATION_LABELS[from]} to transfer.`);
    }
    const newFrom = fromAmount - amount;
    const newTo = (parseInt(product[LOCATION_FIELD[to]]) || 0) + amount;
    await ref.update({ [LOCATION_FIELD[from]]: newFrom, [LOCATION_FIELD[to]]: newTo });
    delete addProductSessions[chatId];
    return bot.sendMessage(chatId,
      `✅ Transferred ${amount} items.\n${LOCATION_LABELS[from]}: ${newFrom}\n${LOCATION_LABELS[to]}: ${newTo}`);
  }

  const field = LOCATION_FIELD[session.location];
  const newAmount = (parseInt(product[field]) || 0) + amount;
  await ref.update({ [field]: newAmount.toString() });
  await db.ref('added_product').push({
    name: product.name,
    code: product.code,
    amount_added: amount,
    date_added: Date.now(),
    new_amount: newAmount,
    location: session.location
  });
  delete addProductSessions[chatId];
  return bot.sendMessage(chatId, `✅ Updated ${LOCATION_LABELS[session.location]} quantity.\nNew total: ${newAmount}`);
}

async function handleEdit(msg, chatId, session) {
  const text = msg.text?.trim();

  if (session.step === 'awaiting_code') {
    if (!text) return;
    const found = await findProductByCode(text);
    if (!found) {
      delete editSessions[chatId];
      return bot.sendMessage(chatId, '❌ Product code check አርጉ.');
    }
    const { key, ...product } = found;
    Object.assign(session, { key, data: product, step: 'menu', changes: {} });
    return sendEditMenu(chatId, product);
  }

  if (session.step === 'menu') {
    if (text === '10') {
      // Save only what was edited, so newer stock values aren't overwritten
      await db.ref(`products/${session.key}`).update({ ...session.changes, updatedAt: Date.now() });
      delete editSessions[chatId];
      const d = session.data;
      await safeSendPhoto(process.env.ADMIN_CHAT_ID, d.image, {
        caption: `✏️ Product Updated:\n\n${productText(d)}\n👤 Edited by: @${msg.from.username || msg.from.first_name}`,
        reply_markup: productButtons(d.code)
      });
      return bot.sendMessage(chatId, '✅ Product updated successfully.');
    }
    if (!EDIT_FIELDS[text]) return bot.sendMessage(chatId, '❌ Invalid choice. Type a number from 1 to 10.');
    const [field, prompt] = EDIT_FIELDS[text];
    session.field = field;
    session.step = 'awaiting_value';
    return bot.sendMessage(chatId, prompt);
  }

  let value = text;
  if (session.field === 'image') value = msg.photo?.[msg.photo.length - 1].file_id;
  if (!value) return;

  if (session.field === 'code') {
    const existing = await findProductByCode(value, session.key);
    if (existing) {
      return bot.sendMessage(chatId, `❌ Code ${value} is already used by "${existing.name}".\nSend a different code or /cancel.`);
    }
  }

  session.data[session.field] = value;
  (session.changes ||= {})[session.field] = value;
  session.step = 'menu';
  return sendEditMenu(chatId, session.data);
}

const NEW_PRODUCT_STEPS = [
  ['name', '📝 Send product name:'],
  ['code', '🔢 Send product code:'],
  ['cost', '💰 Send cost price or type Skip:'],
  ['selling', '💵 Send selling price or type Skip:'],
  ['amount_store', '📦 Enter store amount or Skip:'],
  ['amount_suq', '🏪 Enter Suq amount or Skip:'],
  ['amount_phoenix_suq', '🏪 Enter Phoenix Suq amount or Skip:'],
  ['amount_store_72', '🏬 Enter Store 72 amount or Skip:']
];

async function handleNewProduct(msg, chatId, session) {
  if (session.step === 'awaiting_image') {
    if (msg.photo) {
      session.data.image = msg.photo[msg.photo.length - 1].file_id;
    } else if (msg.document?.mime_type?.startsWith('image/')) {
      session.data.image = msg.document.file_id;
    } else {
      return bot.sendMessage(chatId, '❌ Please send a valid image.');
    }
    session.step = 0;
    return bot.sendMessage(chatId, NEW_PRODUCT_STEPS[0][1]);
  }

  const text = msg.text?.trim();
  if (!text) return;
  const [field] = NEW_PRODUCT_STEPS[session.step];

  if (field === 'code') {
    const existing = await findProductByCode(text);
    if (existing) {
      return bot.sendMessage(chatId, `❌ Code ${text} is already used by "${existing.name}".\nSend a different code or /cancel.`);
    }
  }

  const skippable = field !== 'name' && field !== 'code';
  session.data[field] = skippable && text.toLowerCase() === 'skip' ? null : text;
  session.step++;
  if (session.step < NEW_PRODUCT_STEPS.length) {
    return bot.sendMessage(chatId, NEW_PRODUCT_STEPS[session.step][1]);
  }

  delete userStates[chatId];
  const d = session.data;
  await db.ref('products').push().set({ ...d, createdBy: chatId, createdAt: Date.now() });
  await safeSendPhoto(process.env.ADMIN_CHAT_ID, d.image, {
    caption: `🆕 አዲስ እቃ ተመዝግቧል:\n\n${productText(d)}\n👤 From: @${msg.from.username || msg.from.first_name}`,
    reply_markup: productButtons(d.code)
  });
  return bot.sendMessage(chatId, '✅ Product added and sent to admin.');
}

bot.on('message', async (msg) => {
  const chatId = msg.chat.id;
  if (!isAllowed(chatId) || msg.text?.startsWith('/')) return;

  const flows = [
    [phoenixFillSessions, handlePhoenix],
    [screenshotSessions, handleScreenshot],
    [addProductSessions, handleStock],
    [editSessions, handleEdit],
    [userStates, handleNewProduct]
  ];

  try {
    const active = flows.find(([store]) => store[chatId]);
    if (active) await active[1](msg, chatId, active[0][chatId]);
  } catch (err) {
    logErr('❌ Message flow failed:', err);
    bot.sendMessage(chatId, '❌ Something went wrong. Try again or /cancel.').catch(() => {});
  }
});

// ─── Start Server ──────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`🚀 Server running at http://localhost:${PORT}`);
});