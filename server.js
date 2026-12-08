const express = require("express");
const helmet = require("helmet");
const cookieParser = require("cookie-parser");
const rateLimit = require("express-rate-limit");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");
const PDFDocument = require("pdfkit");
const sharp = require("sharp");

async function getBrandLogoBuffer() {
  const logoPath = path.join(__dirname, "public", "img", "logo.jpg");
  try {
    if (!fs.existsSync(logoPath)) return null;
    // Il file può essere WebP anche se ha estensione .jpg: converti sempre in PNG.
    return await sharp(logoPath).png().toBuffer();
  } catch (err) {
    console.warn("Logo PDF non disponibile:", err.message);
    return null;
  }
}

const app = express();
app.set("trust proxy", 1); // Render: un proxy fidato davanti a Express
const PORT = process.env.PORT || 3000;
const isProd = process.env.NODE_ENV === "production";

if (!process.env.DATABASE_URL) {
  console.error("ERRORE: DATABASE_URL non configurato. Crea un database PostgreSQL.");
  process.exit(1);
}
if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
  console.error("ERRORE: SESSION_SECRET deve contenere almeno 32 caratteri.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: isProd ? { rejectUnauthorized: false } : undefined
});

const allowedOrigins = new Set(["https://thelissofficial.github.io"]);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "100kb" }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, "public")));

const cookieOptions = {
  httpOnly: true,
  secure: isProd,
  sameSite: "strict",
  path: "/",
  maxAge: 7 * 24 * 60 * 60 * 1000
};

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function loadProducts() {
  const file = path.join(__dirname, "prodotti.txt");
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  const products = [];
  for (const line of lines) {
    const parts = line.trim().split(",");
    if (parts.length < 4) continue;
    const [code, name, rawPrice, category] = parts;
    const price = Number(String(rawPrice).replace(",", "."));
    if (code && name && Number.isFinite(price) && price >= 0) {
      products.push({ code: code.trim(), name: name.trim(), price, category: category.trim() });
    }
  }
  return products;
}
// Catalogo in memoria, caricato dal database (tabella products) e aggiornato dopo ogni modifica.
let products = [];
let productByCode = new Map();
async function refreshProductCache() {
  // Solo i prodotti attivi (non sospesi) sono vendibili in cassa.
  const r = await pool.query("SELECT id,code,name,price,category,staff_gift_allowed FROM products WHERE active ORDER BY id");
  products = r.rows.map(p => ({ id: Number(p.id), code: p.code, name: p.name, price: Number(p.price), category: p.category, staffGiftAllowed: p.staff_gift_allowed !== false }));
  productByCode = new Map(products.map(p => [p.code, p]));
}

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_users (
      id BIGSERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin','operatore','resocontista','magazziniere')),
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS user_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS access_logs (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT REFERENCES app_users(id) ON DELETE SET NULL,
      username TEXT NOT NULL,
      role TEXT NOT NULL,
      logged_in_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS login_attempts (
      id BIGSERIAL PRIMARY KEY,
      username TEXT NOT NULL,
      succeeded BOOLEAN NOT NULL,
      attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_login_attempts_at ON login_attempts(attempted_at DESC);
    CREATE INDEX IF NOT EXISTS idx_access_logs_logged_in_at ON access_logs(logged_in_at DESC);
    CREATE TABLE IF NOT EXISTS cash_sessions (
      id BIGSERIAL PRIMARY KEY,
      opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      closed_at TIMESTAMPTZ,
      opened_by BIGINT REFERENCES app_users(id),
      closed_by BIGINT REFERENCES app_users(id),
      opening_fund NUMERIC(12,2) NOT NULL DEFAULT 250.00,
      closing_cash NUMERIC(12,2),
      closing_pos NUMERIC(12,2)
    );
    CREATE TABLE IF NOT EXISTS sales (
      id BIGSERIAL PRIMARY KEY,
      cash_session_id BIGINT NOT NULL REFERENCES cash_sessions(id),
      user_id BIGINT NOT NULL REFERENCES app_users(id),
      payment_method TEXT NOT NULL CHECK (payment_method IN ('Contanti','POS','Staff')),
      total NUMERIC(12,2) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS sale_items (
      id BIGSERIAL PRIMARY KEY,
      sale_id BIGINT NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
      product_code TEXT,
      product_name TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      unit_price NUMERIC(12,2) NOT NULL,
      discount_percent NUMERIC(5,2) NOT NULL DEFAULT 0,
      discount_reason TEXT NOT NULL DEFAULT ''
    );
    ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS discount_reason TEXT NOT NULL DEFAULT '';
    ALTER TABLE app_users DROP CONSTRAINT IF EXISTS app_users_role_check;
    ALTER TABLE app_users ADD CONSTRAINT app_users_role_check CHECK (role IN ('admin','operatore','resocontista','magazziniere'));
    ALTER TABLE sales DROP CONSTRAINT IF EXISTS sales_payment_method_check;
    UPDATE sales SET payment_method='Staff' WHERE payment_method='NOI';
    ALTER TABLE sales ADD CONSTRAINT sales_payment_method_check CHECK (payment_method IN ('Contanti','POS','Staff'));
    ALTER TABLE sales ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ;
    ALTER TABLE sales ADD COLUMN IF NOT EXISTS voided_by BIGINT REFERENCES app_users(id);
    ALTER TABLE sales ADD COLUMN IF NOT EXISTS void_reason TEXT;
    CREATE INDEX IF NOT EXISTS idx_sales_cash_session ON sales(cash_session_id);
    SELECT setval(pg_get_serial_sequence('cash_sessions','id'), GREATEST(COALESCE((SELECT MAX(id) FROM cash_sessions),1), (SELECT last_value FROM cash_sessions_id_seq)), (SELECT is_called FROM cash_sessions_id_seq) OR EXISTS (SELECT 1 FROM cash_sessions));
    CREATE INDEX IF NOT EXISTS idx_sale_items_product ON sale_items(product_code, product_name);
    CREATE INDEX IF NOT EXISTS idx_user_sessions_expiry ON user_sessions(expires_at);
    CREATE TABLE IF NOT EXISTS products (
      id BIGSERIAL PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      price NUMERIC(12,2) NOT NULL CHECK (price >= 0),
      category TEXT NOT NULL,
      stock INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE products ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE products ADD COLUMN IF NOT EXISTS staff_gift_allowed BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE sales ADD COLUMN IF NOT EXISTS cash_received NUMERIC(12,2) NOT NULL DEFAULT 0;
    ALTER TABLE sales ADD COLUMN IF NOT EXISTS cash_change NUMERIC(12,2) NOT NULL DEFAULT 0;
    ALTER TABLE app_users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
    UPDATE sales SET cash_received=total WHERE payment_method='Contanti' AND cash_received=0 AND total>0;
    ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS product_id BIGINT;
    CREATE TABLE IF NOT EXISTS expired_product_reports (
      id BIGSERIAL PRIMARY KEY,
      product_code TEXT NOT NULL,
      product_name TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      reported_by BIGINT REFERENCES app_users(id),
      reported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      resolved_at TIMESTAMPTZ,
      resolved_by BIGINT REFERENCES app_users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_expired_product_reports_open ON expired_product_reports(resolved_at, reported_at DESC);
  `);

  // Prima installazione: importa il catalogo iniziale da prodotti.txt (scorte a 0).
  const productCount = await pool.query("SELECT COUNT(*)::int AS n FROM products");
  if (!productCount.rows[0].n) {
    for (const p of loadProducts()) {
      await pool.query(
        "INSERT INTO products(code,name,price,category) VALUES($1,$2,$3,$4) ON CONFLICT (code) DO NOTHING",
        [p.code, p.name, p.price, p.category]
      );
    }
    console.log("Catalogo iniziale importato da prodotti.txt.");
  }
  await refreshProductCache();

  const username = (process.env.ADMIN_USERNAME || "").trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || "";
  if (username && password) {
    if (password.length < 12) throw new Error("ADMIN_PASSWORD deve avere almeno 12 caratteri.");
    const existing = await pool.query("SELECT id FROM app_users WHERE username=$1", [username]);
    if (!existing.rowCount) {
      const hash = await bcrypt.hash(password, 12);
      await pool.query(
        "INSERT INTO app_users(username,password_hash,role) VALUES($1,$2,'admin')",
        [username, hash]
      );
      console.log("Account amministratore iniziale creato.");
    }
  } else {
    console.warn("ADMIN_USERNAME/ADMIN_PASSWORD non configurati: crea l'admin nelle variabili d'ambiente e riavvia.");
  }

}

async function auth(req, res, next) {
  try {
    const authHeader = String(req.headers.authorization || "");
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : req.cookies.cinematta_session;
    if (!token) return res.status(401).json({ error: "Accesso richiesto." });
    const result = await pool.query(`
      SELECT u.id, u.username, u.role, u.active
      FROM user_sessions s JOIN app_users u ON u.id=s.user_id
      WHERE s.token_hash=$1 AND s.expires_at > NOW() AND u.deleted_at IS NULL
    `, [sha256(token)]);
    if (!result.rowCount || !result.rows[0].active) {
      res.clearCookie("cinematta_session", { path: "/" });
      return res.status(401).json({ error: "Sessione non valida." });
    }
    req.user = result.rows[0];
    next();
  } catch (err) {
    next(err);
  }
}
function adminOnly(req, res, next) {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Operazione riservata agli amministratori." });
  next();
}
// Permessi per ruolo: elenchi di ruoli AMMESSI (mai "tutti tranne"), così un ruolo nuovo parte senza accessi.
const roleDenied = (res, message) => res.status(403).json({ error: message || "Operazione non consentita per il tuo ruolo." });
// Cassa: vendite, apertura/chiusura, annulli.
function cashierOnly(req, res, next) {
  if (["admin", "operatore"].includes(req.user.role)) return next();
  roleDenied(res, req.user.role === "resocontista" ? "Il ruolo Resocontista è in sola lettura." : null);
}
// Resoconti delle casse (elenco, transazioni, PDF, CSV).
// Prenotazione (da 1 a 148 persone): 0,50 € ogni 5 persone (1-5 → 0,50 €; 6-10 → 1,00 €; 11-15 → 1,50 € ...). Il prezzo lo calcola sempre il server.
function bookingFor(item){const n=Number(item.people);if(!Number.isInteger(n)||n<1||n>148)return null;return{name:"Prenotazione ("+n+(n===1?" persona)":" persone)"),price:Math.ceil(n/5)*0.5};}
function reportReader(req, res, next) {
  if (["admin", "resocontista"].includes(req.user.role)) return next();
  roleDenied(res);
}
async function activeCashSession(client = pool) {
  const r = await client.query("SELECT * FROM cash_sessions WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1");
  return r.rows[0] || null;
}

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false });
app.get("/api/health", (req, res) => res.json({ ok: true }));

const simulations = new Map();
function simulationFor(userId) {
  let sim=simulations.get(String(userId));
  if(!sim){sim={openedAt:null,closedAt:null,sales:[],nextSaleId:1};simulations.set(String(userId),sim);}
  return sim;
}
app.get("/api/sim/current",auth,adminOnly,(req,res)=>{
  const sim=simulationFor(req.user.id),active=!!sim.openedAt&&!sim.closedAt;
  const t=sim.sales.reduce((v,x)=>{v.revenue+=x.total;if(x.payment_method==="Contanti")v.cash+=x.total;else if(x.payment_method==="POS")v.pos+=x.total;v.transactions++;return v;},{revenue:0,cash:0,pos:0,transactions:0});
  const noiUsed=sim.sales.filter(x=>x.payment_method==="Staff").reduce((n,x)=>n+x.items.reduce((m,i)=>m+i.quantity,0),0);
  const items={};sim.sales.forEach(x=>x.items.forEach(i=>items[i.name]=(items[i.name]||0)+i.quantity));
  res.json({cashSession:active?{id:"SIM",opened_at:sim.openedAt,opening_fund:"250.00"}:null,totals:{revenue:t.revenue.toFixed(2),cash:t.cash.toFixed(2),pos:t.pos.toFixed(2),transactions:t.transactions},items:Object.entries(items).map(([name,quantity])=>({name,quantity})),noi:{used:noiUsed,limit:STAFF_LIMIT}});
});
app.post("/api/sim/open",auth,adminOnly,(req,res)=>{
  const sim=simulationFor(req.user.id);if(sim.openedAt&&!sim.closedAt)return res.status(409).json({error:"La simulazione è già aperta."});
  sim.openedAt=new Date().toISOString();sim.closedAt=null;sim.sales=[];sim.nextSaleId=1;res.status(201).json({ok:true});
});
app.post("/api/sim/sales",auth,adminOnly,(req,res)=>{
  const sim=simulationFor(req.user.id);if(!sim.openedAt||sim.closedAt)return res.status(409).json({error:"Apri prima la cassa di simulazione."});
  const {paymentMethod,items,cashReceived}=req.body||{};
  if(!["Contanti","POS","Staff"].includes(paymentMethod)||!Array.isArray(items)||!items.length||items.length>100)return res.status(400).json({error:"Dati di vendita non validi."});
  const isNoi=paymentMethod==="Staff";
  if(isNoi){
    if(items.some(i=>!i.code))return res.status(400).json({error:"Staff vale solo per i prodotti, non per biglietti e prenotazioni."});
    const used=sim.sales.filter(x=>x.payment_method==="Staff").reduce((n,x)=>n+x.items.reduce((m,i)=>m+i.quantity,0),0);
    const asked=items.reduce((n,i)=>n+Number(i.quantity||0),0);
    if(used+asked>STAFF_LIMIT)return res.status(409).json({error:`Staff: in questa cassa ne restano ${Math.max(0,STAFF_LIMIT-used)} su ${STAFF_LIMIT}. Omaggio non registrato.`});
  }
  let total=0;const normalized=[];
  for(const item of items){
    const quantity=Number(item.quantity),discount=Number(item.discount||0),discountReason=String(item.discountReason||"").trim().slice(0,250);
    if(!Number.isInteger(quantity)||quantity<1||quantity>999||!Number.isFinite(discount)||discount<0||discount>100)return res.status(400).json({error:"Quantità o sconto non validi."});
    if(discount>0&&!discountReason)return res.status(400).json({error:"Inserisci la motivazione obbligatoria dello sconto."});
    let p;if(item.code){p=productByCode.get(String(item.code));if(isNoi&&p&&p.staffGiftAllowed===false)return res.status(409).json({error:p.name+": questo prodotto non può essere regalato allo Staff."});}else if(item.ticket===true){const price=Number(item.price);if(!Number.isFinite(price)||price<=0||price>1000)return res.status(400).json({error:"Prezzo biglietto non valido."});p={name:"Biglietto Cinema",price};}else if(item.booking===true){p=bookingFor(item);if(!p)return res.status(400).json({error:"Numero di persone non valido per la prenotazione."});}
    if(!p)return res.status(400).json({error:"Prodotto non valido."});
    const price=isNoi?0:Number(p.price);total+=price*quantity*(1-discount/100);normalized.push({name:p.name,quantity,price,discount:isNoi?0:discount,discountReason:isNoi? "":discountReason});
  }
  total=Math.round((total+Number.EPSILON)*100)/100;
  if(paymentMethod==="Contanti"&&(!Number.isFinite(Number(cashReceived))||Number(cashReceived)<total))return res.status(400).json({error:"Contanti insufficienti o non validi."});
  const received=paymentMethod==="Contanti"?Number(cashReceived):0;
  const change=paymentMethod==="Contanti"?Math.round((received-total+Number.EPSILON)*100)/100:0;
  const available=250+sim.sales.filter(x=>x.payment_method==="Contanti").reduce((n,x)=>n+x.cash_received-x.cash_change,0);
  if(paymentMethod==="Contanti"&&change>available)return res.status(409).json({error:"Resto non erogabile: disponibilità in cassa "+available.toFixed(2)+" €, resto richiesto "+change.toFixed(2)+" €."});
  sim.sales.push({id:sim.nextSaleId++,created_at:new Date().toISOString(),payment_method:paymentMethod,total,items:normalized,cash_received:received,cash_change:change});
  res.json({ok:true,total,change});
});
app.post("/api/sim/reset",auth,adminOnly,(req,res)=>{simulations.delete(String(req.user.id));res.json({ok:true});});
app.post("/api/sim/close",auth,adminOnly,(req,res)=>{
  const sim=simulationFor(req.user.id);if(!sim.openedAt||sim.closedAt)return res.status(409).json({error:"Nessuna cassa di simulazione aperta."});
  sim.closedAt=new Date().toISOString();res.json({ok:true});
});


app.post("/api/login", loginLimiter, async (req, res, next) => {
  try {
    const username = String(req.body.username || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    if (!username || !password) return res.status(400).json({ error: "Inserisci utente e password." });
    const r = await pool.query("SELECT * FROM app_users WHERE username=$1 AND active=TRUE AND deleted_at IS NULL", [username]);
    const user = r.rows[0];
    const valid = user ? await bcrypt.compare(password, user.password_hash) : await bcrypt.hash(password, 10).then(() => false);
    if (!valid) {
      await pool.query("INSERT INTO login_attempts(username,succeeded) VALUES($1,FALSE)", [username]);
      return res.status(401).json({ error: "Credenziali non valide." });
    }
    await pool.query("INSERT INTO login_attempts(username,succeeded) VALUES($1,TRUE)", [username]);
    const token = crypto.randomBytes(32).toString("base64url");
    await pool.query("INSERT INTO user_sessions(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '7 days')", [sha256(token), user.id]);
    res.cookie("cinematta_session", token, cookieOptions);
    res.json({ token, user: { username: user.username, role: user.role } });
  } catch (err) { next(err); }
});


app.get("/api/admin/login-attempts", auth, adminOnly, async (req, res, next) => {
  try { const r=await pool.query("SELECT username,succeeded,attempted_at FROM login_attempts ORDER BY attempted_at DESC,id DESC LIMIT 500"); res.json({attempts:r.rows}); }
  catch(err){next(err);}
});
app.get("/api/admin/login-attempts.csv", auth, adminOnly, async (req,res,next)=>{
  try {
    const r=await pool.query("SELECT username,succeeded,attempted_at FROM login_attempts ORDER BY attempted_at DESC,id DESC");
    const q=v=>'"'+String(v??"").replace(/"/g,'""')+'"';
    const rows=[["Nome utente","Esito","Data e ora"],...r.rows.map(x=>[x.username,x.succeeded?"Riuscito":"Fallito",new Date(x.attempted_at).toISOString()])];
    res.setHeader("Content-Type","text/csv; charset=utf-8"); res.setHeader("Content-Disposition",'attachment; filename="tentativi-accesso.csv"');
    res.send("\\uFEFF"+rows.map(row=>row.map(q).join(";")).join("\\r\\n"));
  } catch(err){next(err);}
});
app.get("/api/admin/login-attempts.pdf", auth, adminOnly, async (req,res,next)=>{
  try {
    const r=await pool.query("SELECT username,succeeded,attempted_at FROM login_attempts ORDER BY attempted_at DESC,id DESC");
    const doc=new PDFDocument({size:"A4",layout:"landscape",margin:36,info:{Title:"Tentativi di accesso"}});
    res.setHeader("Content-Type","application/pdf"); res.setHeader("Content-Disposition",'attachment; filename="tentativi-accesso.pdf"'); doc.pipe(res);
    doc.fontSize(18).text("Tentativi di accesso"); doc.moveDown().fontSize(9);
    for(const x of r.rows){if(doc.y>540)doc.addPage();const dt=new Intl.DateTimeFormat("it-IT",{dateStyle:"short",timeStyle:"medium",timeZone:"Europe/Rome"}).format(new Date(x.attempted_at));doc.text(x.username+" · "+(x.succeeded?"Riuscito":"Fallito")+" · "+dt);}
    if(!r.rowCount)doc.text("Nessun tentativo registrato."); doc.end();
  } catch(err){next(err);}
});
app.post("/api/app-open", auth, async (req, res, next) => {
  try {
    await pool.query("INSERT INTO access_logs(user_id,username,role) VALUES($1,$2,$3)", [req.user.id, req.user.username, req.user.role]);
    res.json({ ok: true });
  } catch (err) { next(err); }
});
app.get("/api/admin/access-logs", auth, adminOnly, async (req, res, next) => {
  try {
    const r = await pool.query("SELECT id, username, role, logged_in_at FROM access_logs ORDER BY logged_in_at DESC, id DESC LIMIT 300");
    res.json({ logs: r.rows });
  } catch (err) { next(err); }
});
app.get("/api/admin/access-logs.csv", auth, adminOnly, async (req, res, next) => {
  try {
    const r = await pool.query("SELECT username, role, logged_in_at FROM access_logs ORDER BY logged_in_at DESC, id DESC");
    const quote = value => '"' + String(value ?? "").replace(/"/g, '""') + '"';
    const rows = [["Utente","Ruolo","Data e ora apertura programma"]];
    r.rows.forEach(x => rows.push([x.username, x.role, new Date(x.logged_in_at).toISOString()]));
    const csv = "\uFEFF" + rows.map(row => row.map(quote).join(";")).join("\r\n");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="registro-accessi.csv"');
    res.send(csv);
  } catch (err) { next(err); }
});
app.get("/api/admin/access-logs.pdf", auth, adminOnly, async (req, res, next) => {
  try {
    const r = await pool.query("SELECT username, role, logged_in_at FROM access_logs ORDER BY logged_in_at DESC, id DESC");
    const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 36, info: { Title: "Registro aperture programma - Cinematta POS", Author: "Cinematta POS" } });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", 'attachment; filename="registro-accessi.pdf"');
    doc.pipe(res);
    const dateText = value => new Intl.DateTimeFormat("it-IT", { dateStyle: "short", timeStyle: "medium", timeZone: "Europe/Rome" }).format(new Date(value));
    const drawHeader = () => {
      doc.fontSize(18).fillColor("#172B46").text("Registro aperture programma - Cinematta POS");
      doc.moveDown(0.35).fontSize(9).fillColor("#667085").text("Utente · Ruolo · Data e ora apertura (Europe/Rome)");
      doc.moveDown(0.7);
      doc.fontSize(9).fillColor("#172B46");
    };
    drawHeader();
    if (!r.rowCount) doc.fillColor("#667085").text("Nessun accesso registrato.");
    for (const row of r.rows) {
      if (doc.y > 520) { doc.addPage(); drawHeader(); }
      doc.fillColor("#172B46").text(row.username, 36, doc.y, { continued: true, width: 150 });
      doc.text(row.role, 190, doc.y, { continued: true, width: 110 });
      doc.text(dateText(row.logged_in_at), 310, doc.y);
      doc.moveDown(0.35);
      doc.strokeColor("#E4E7EC").moveTo(36, doc.y).lineTo(806, doc.y).stroke();
      doc.moveDown(0.35);
    }
    doc.end();
  } catch (err) { next(err); }
});

app.post("/api/logout", async (req, res, next) => {
  try {
    const authHeader = String(req.headers.authorization || "");
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : req.cookies.cinematta_session;
    if (token) await pool.query("DELETE FROM user_sessions WHERE token_hash=$1", [sha256(token)]);
    res.clearCookie("cinematta_session", { path: "/", secure: isProd, sameSite: "strict", httpOnly: true });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

app.get("/api/me", auth, (req, res) => res.json({ user: { username: req.user.username, role: req.user.role } }));
// Elenco per la cassa, con le scorte lette dal database al momento della richiesta.
app.get("/api/products", auth, cashierOnly, async (req, res, next) => {
  try {
    const r = await pool.query("SELECT code,name,price,category,stock,staff_gift_allowed FROM products WHERE active ORDER BY id");
    res.json({ products: r.rows.map(p => ({ code: p.code, name: p.name, price: Number(p.price), category: p.category, stock: p.stock, staffGiftAllowed: p.staff_gift_allowed !== false })) });
  } catch (err) { next(err); }
});

// Omaggi per lo staff (pulsante Staff): al massimo 4 pezzi per ogni cassa, a prezzo zero.
const STAFF_LIMIT = 4;

async function getProductRanking() {
  const r = await pool.query(`
    SELECT p.code, p.name,
           COALESCE(SUM(si.quantity) FILTER (WHERE s.id IS NOT NULL), 0)::int AS quantity
    FROM products p
    LEFT JOIN sale_items si ON si.product_code=p.code
    LEFT JOIN sales s ON s.id=si.sale_id
      AND s.voided_at IS NULL
      AND s.payment_method <> 'Staff'
    GROUP BY p.id, p.code, p.name
    ORDER BY quantity DESC, p.name ASC
  `);
  return r.rows;
}
app.get("/api/ranking", auth, reportReader, async (req, res, next) => {
  try {
    res.json({ ranking: await getProductRanking() });
  } catch (err) { next(err); }
});
app.get("/api/ranking.csv", auth, reportReader, async (req, res, next) => {
  try {
    const ranking = await getProductRanking();
    const quote = value => '"' + String(value ?? "").replace(/"/g, '""') + '"';
    const rows = [["Posizione","Codice prodotto","Prodotto","Quantità venduta"]];
    ranking.forEach((item,index) => rows.push([index+1,item.code,item.name,item.quantity]));
    const csv = "\uFEFF" + rows.map(row => row.map(quote).join(";")).join("\r\n");
    res.setHeader("Content-Type","text/csv; charset=utf-8");
    res.setHeader("Content-Disposition",'attachment; filename="classifica-prodotti.csv"');
    res.send(csv);
  } catch (err) { next(err); }
});
app.get("/api/ranking.pdf", auth, reportReader, async (req, res, next) => {
  try {
    const ranking = await getProductRanking();
    const doc = new PDFDocument({size:"A4",margin:42,info:{Title:"Classifica prodotti - Cinematta POS",Author:"Cinematta POS"}});
    res.setHeader("Content-Type","application/pdf");
    res.setHeader("Content-Disposition",'attachment; filename="classifica-prodotti.pdf"');
    doc.pipe(res);
    const left=42, width=511, navy="#172B46", muted="#5C6878";
    doc.rect(0,0,595,88).fill(navy);
    const brandLogo = await getBrandLogoBuffer();
    if (brandLogo) {
      try { doc.image(brandLogo,left,10,{fit:[76,68]}); }
      catch (err) { console.warn("Logo PDF ignorato:", err.message); }
    }
    const headingLeft = brandLogo ? left+88 : left;
    doc.fillColor("#FFFFFF").font("Helvetica-Bold").fontSize(19).text("CINEMATTA POS",headingLeft,19);
    doc.font("Helvetica").fontSize(10).fillColor("#E0E8F1").text("CLASSIFICA STORICA PRODOTTI",headingLeft,47);
    doc.y=108;
    doc.fillColor(navy).font("Helvetica-Bold").fontSize(14).text("Classifica prodotti",left,doc.y);
    doc.moveDown(0.35);
    doc.fillColor(muted).font("Helvetica").fontSize(8).text("Generata il "+new Date().toLocaleString("it-IT",{timeZone:"Europe/Rome"}),left,doc.y);
    doc.moveDown(1);
    const drawHeader=()=>{
      const y=doc.y;
      doc.rect(left,y,width,23).fill(navy);
      doc.fillColor("#FFFFFF").font("Helvetica-Bold").fontSize(8);
      doc.text("N.",left+7,y+7,{width:35});
      doc.text("Codice",left+45,y+7,{width:105});
      doc.text("Prodotto",left+155,y+7,{width:270});
      doc.text("Quantità",left+425,y+7,{width:78,align:"right"});
      doc.y=y+29;
    };
    drawHeader();
    if(!ranking.length){
      doc.fillColor(muted).font("Helvetica").fontSize(9).text("Nessuna vendita registrata.",left,doc.y);
    } else {
      ranking.forEach((item,index)=>{
        if(doc.y>755){doc.addPage();drawHeader();}
        const y=doc.y;
        if(index%2===1)doc.rect(left,y,width,21).fill("#F2F5F8");
        doc.fillColor("#263445").font("Helvetica").fontSize(8);
        doc.text(String(index+1),left+7,y+6,{width:35});
        doc.text(String(item.code||"—"),left+45,y+6,{width:105,ellipsis:true});
        doc.text(String(item.name||"—"),left+155,y+6,{width:270,ellipsis:true});
        doc.font("Helvetica-Bold").text(String(item.quantity),left+425,y+6,{width:78,align:"right"});
        doc.y=y+22;
      });
    }
    doc.end();
  } catch (err) { next(err); }
});

app.get("/api/sales/current", auth, cashierOnly, async (req, res, next) => {
  try {
    const cash = await activeCashSession();
    if (!cash) return res.json({ cashSession: null, totals: { revenue: "0.00", cash: "0.00", pos: "0.00", transactions: 0 }, items: [], noi: { used: 0, limit: STAFF_LIMIT } });
    const totals = await pool.query(`
      SELECT COALESCE(SUM(total),0)::numeric(12,2) AS revenue,
        COALESCE(SUM(total) FILTER (WHERE payment_method='Contanti'),0)::numeric(12,2) AS cash,
        COALESCE(SUM(total) FILTER (WHERE payment_method='POS'),0)::numeric(12,2) AS pos,
        COUNT(*)::int AS transactions
      FROM sales WHERE cash_session_id=$1 AND voided_at IS NULL
    `, [cash.id]);
    const items = await pool.query(`
      SELECT si.product_name AS name, SUM(si.quantity)::int AS quantity
      FROM sale_items si JOIN sales s ON s.id=si.sale_id
      WHERE s.cash_session_id=$1 AND s.voided_at IS NULL GROUP BY si.product_name ORDER BY SUM(si.quantity) DESC
    `, [cash.id]);
    const noi = await pool.query("SELECT COALESCE(SUM(si.quantity),0)::int AS used FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE s.cash_session_id=$1 AND s.payment_method='Staff' AND s.voided_at IS NULL", [cash.id]);
    res.json({ cashSession: cash, totals: totals.rows[0], items: items.rows, noi: { used: noi.rows[0].used, limit: STAFF_LIMIT } });
  } catch (err) { next(err); }
});

app.post("/api/cash/open", auth, cashierOnly, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(72419381)");
    const existing = await activeCashSession(client);
    if (existing) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Esiste già una cassa aperta (#" + existing.id + ")." });
    }
    const created = await client.query("INSERT INTO cash_sessions(opened_by,opening_fund) VALUES($1,250.00) RETURNING *", [req.user.id]);
    await client.query("COMMIT");
    res.status(201).json({ ok: true, cashSession: created.rows[0] });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    next(err);
  } finally { client.release(); }
});

app.post("/api/sales", auth, cashierOnly, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { paymentMethod, items, cashReceived } = req.body || {};
    if (!["Contanti", "POS", "Staff"].includes(paymentMethod) || !Array.isArray(items) || !items.length || items.length > 100) {
      return res.status(400).json({ error: "Dati di vendita non validi." });
    }
    const isNoi = paymentMethod === "Staff";
    let total = 0;
    let noiQuantity = 0;
    const normalized = [];
    for (const item of items) {
      const quantity = Number(item.quantity);
      const discount = isNoi ? 0 : Number(item.discount || 0);
      const discountReason = String(item.discountReason || "").trim().slice(0, 250);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999 || !Number.isFinite(discount) || discount < 0 || discount > 100) {
        return res.status(400).json({ error: "Quantità o sconto non validi." });
      }
      if (discount > 0 && !discountReason) return res.status(400).json({ error: "Inserisci la motivazione obbligatoria dello sconto." });
      if (isNoi) {
        if (!item.code) return res.status(400).json({ error: "Staff vale solo per i prodotti, non per biglietti e prenotazioni." });
        noiQuantity += quantity;
      }
      let product;
      if (item.code) {
        product = productByCode.get(String(item.code));
        if (!product) return res.status(400).json({ error: "Prodotto non presente nel catalogo." });
        if (isNoi && product.staffGiftAllowed === false) return res.status(409).json({ error: product.name + ": questo prodotto non può essere regalato allo Staff." });
      } else if (item.ticket === true) {
        const price = Number(item.price);
        if (!Number.isFinite(price) || price <= 0 || price > 1000) return res.status(400).json({ error: "Prezzo biglietto non valido." });
        product = { id: null, code: null, name: "Biglietto Cinema", price };
      } else if (item.booking === true) {
        product = bookingFor(item);
        if (!product) return res.status(400).json({ error: "Numero di persone non valido per la prenotazione." });
        product = { id: null, code: null, ...product };
      } else {
        return res.status(400).json({ error: "Riga vendita non valida." });
      }
      const unitPrice = isNoi ? 0 : Number(product.price);
      total += unitPrice * quantity * (1 - discount / 100);
      normalized.push({ id: product.id ?? null, code: product.code, name: product.name, quantity, unitPrice, discount, discountReason: discount > 0 ? discountReason : "" });
    }
    total = Math.round((total + Number.EPSILON) * 100) / 100;
    if (isNoi && noiQuantity > STAFF_LIMIT) return res.status(400).json({ error: `Staff: massimo ${STAFF_LIMIT} prodotti per cassa.` });
    if (paymentMethod === "Contanti") {
      const received = Number(cashReceived);
      if (!Number.isFinite(received) || received < total) return res.status(400).json({ error: "Contanti insufficienti o non validi." });
    }

    await client.query("BEGIN");
    const cash = await activeCashSession(client);
    if (!cash) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Nessuna cassa aperta. Premi prima APRI CASSA." });
    }
    if (isNoi) {
      // Il lock evita che due casse superino insieme il limite di omaggi.
      await client.query("SELECT pg_advisory_xact_lock(72419382)");
      const used = await client.query("SELECT COALESCE(SUM(si.quantity),0)::int AS used FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE s.cash_session_id=$1 AND s.payment_method='Staff' AND s.voided_at IS NULL", [cash.id]);
      if (used.rows[0].used + noiQuantity > STAFF_LIMIT) {
        await client.query("ROLLBACK");
        const left = Math.max(0, STAFF_LIMIT - used.rows[0].used);
        return res.status(409).json({ error: `Staff: in questa cassa ne restano ${left} su ${STAFF_LIMIT}. Omaggio non registrato.` });
      }
    }
    const received = paymentMethod === "Contanti" ? Number(cashReceived) : 0;
    const change = paymentMethod === "Contanti" ? Math.round((received-total+Number.EPSILON)*100)/100 : 0;
    if (paymentMethod === "Contanti") {
      const lockedCash = await client.query("SELECT id,opening_fund FROM cash_sessions WHERE id=$1 FOR UPDATE",[cash.id]);
      const drawer = await client.query("SELECT COALESCE(SUM(cash_received-cash_change),0)::numeric(12,2) AS net FROM sales WHERE cash_session_id=$1 AND payment_method='Contanti' AND voided_at IS NULL",[cash.id]);
      const available = Number(lockedCash.rows[0].opening_fund) + Number(drawer.rows[0].net);
      if (change > available) { await client.query("ROLLBACK"); return res.status(409).json({error:"Resto non erogabile: disponibilità in cassa "+available.toFixed(2)+" €, resto richiesto "+change.toFixed(2)+" €."}); }
    }
    const sale = await client.query(
      "INSERT INTO sales(cash_session_id,user_id,payment_method,total,cash_received,cash_change) VALUES($1,$2,$3,$4,$5,$6) RETURNING id",
      [cash.id, req.user.id, paymentMethod, total, received, change]
    );
    for (const item of normalized) {
      if (item.id) {
        // Le scorte non scendono mai sotto zero: con 0 pezzi (o meno di quelli richiesti) la vendita è bloccata.
        // Il controllo sta nello stesso UPDATE che scala, quindi vale anche se due casse vendono insieme.
        const upd = await client.query("UPDATE products SET stock = stock - $2 WHERE id=$1 AND active AND stock >= $2 RETURNING stock", [item.id, item.quantity]);
        if (!upd.rowCount) {
          await client.query("ROLLBACK");
          const left = await pool.query("SELECT stock FROM products WHERE id=$1 AND active", [item.id]);
          const available = left.rowCount ? Math.max(0, left.rows[0].stock) : 0;
          return res.status(409).json({ error: available > 0
            ? `${item.name}: disponibili solo ${available} (ne hai richiesti ${item.quantity}). Vendita non registrata.`
            : `${item.name}: esaurito o non disponibile. Vendita non registrata.` });
        }
      }
      await client.query(
        "INSERT INTO sale_items(sale_id,product_code,product_name,quantity,unit_price,discount_percent,product_id,discount_reason) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
        [sale.rows[0].id, item.code, item.name, item.quantity, item.unitPrice, item.discount, item.id, item.discountReason]
      );
    }
    await client.query("COMMIT");
    res.json({ ok: true, total, change });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    next(err);
  } finally { client.release(); }
});

app.post("/api/cash/close/:id", auth, cashierOnly, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const id = Number(req.params.id);
    const current = await client.query("SELECT * FROM cash_sessions WHERE id=$1 AND closed_at IS NULL FOR UPDATE", [id]);
    if (!current.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Cassa non aperta o già chiusa." });
    }
    const sums = await client.query(`
      SELECT
        COALESCE(SUM(total) FILTER (WHERE payment_method='Contanti'),0)::numeric(12,2) AS cash,
        COALESCE(SUM(total) FILTER (WHERE payment_method='POS'),0)::numeric(12,2) AS pos
      FROM sales WHERE cash_session_id=$1 AND voided_at IS NULL
    `, [id]);
    await client.query(
      "UPDATE cash_sessions SET closed_at=NOW(), closed_by=$2, closing_cash=$3, closing_pos=$4 WHERE id=$1",
      [id, req.user.id, sums.rows[0].cash, sums.rows[0].pos]
    );
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    next(err);
  } finally { client.release(); }
});

app.get("/api/reports", auth, reportReader, async (req, res, next) => {
  try {
    const params = [];
    let where = "";
    let salesJoin = "LEFT JOIN sales s ON s.cash_session_id=c.id";
    if (req.user.role === "operatore") {
      params.push(req.user.id);
      salesJoin = "LEFT JOIN sales s ON s.cash_session_id=c.id AND s.user_id=$1";
      where = "WHERE EXISTS (SELECT 1 FROM sales sx WHERE sx.cash_session_id=c.id AND sx.user_id=$1)";
    }
    const r = await pool.query(`
      SELECT c.id,c.opened_at,c.closed_at,c.opening_fund,c.closing_cash,c.closing_pos,
              (SELECT COUNT(*) FROM cash_sessions c2 WHERE (c2.opened_at AT TIME ZONE 'Europe/Rome')::date = (c.opened_at AT TIME ZONE 'Europe/Rome')::date AND (c2.opened_at,c2.id) <= (c.opened_at,c.id))::int AS daily_number,
             COALESCE(SUM(s.total) FILTER (WHERE s.voided_at IS NULL),0)::numeric(12,2) AS revenue,
             COUNT(DISTINCT s.id) FILTER (WHERE s.voided_at IS NULL)::int AS transactions,
             opener.username AS opened_by_name, closer.username AS closed_by_name
      FROM cash_sessions c
      ${salesJoin}
      LEFT JOIN app_users opener ON opener.id=c.opened_by
      LEFT JOIN app_users closer ON closer.id=c.closed_by
      ${where}
      GROUP BY c.id,opener.username,closer.username
      ORDER BY c.id DESC LIMIT 200
    `, params);
    res.json({ cashSessions: r.rows });
  } catch (err) { next(err); }
});

app.get("/api/reports/:id/sales", auth, reportReader, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Cassa non valida." });
    const params = [id];
    let own = "";
    if (req.user.role === "operatore") { params.push(req.user.id); own = "AND s.user_id=$2"; }
    const r = await pool.query("SELECT s.id,s.created_at,s.total,s.payment_method,s.voided_at,s.void_reason,u.username, COALESCE(string_agg(si.product_name || ' × ' || si.quantity, ', ' ORDER BY si.id), '') AS items FROM sales s JOIN app_users u ON u.id=s.user_id LEFT JOIN sale_items si ON si.sale_id=s.id WHERE s.cash_session_id=$1 " + own + " GROUP BY s.id,u.username ORDER BY s.created_at DESC", params);
    res.json({ sales: r.rows });
  } catch (err) { next(err); }
});
// Se la cassa è già chiusa, i totali Contanti/POS salvati alla chiusura vanno ricalcolati
// dopo ogni correzione fatta da un amministratore (annullo o cambio pagamento).
async function recalcClosedSessionTotals(client, sessionId) {
  await client.query(`UPDATE cash_sessions c SET
      closing_cash=(SELECT COALESCE(SUM(total) FILTER (WHERE payment_method='Contanti'),0) FROM sales WHERE cash_session_id=c.id AND voided_at IS NULL),
      closing_pos=(SELECT COALESCE(SUM(total) FILTER (WHERE payment_method='POS'),0) FROM sales WHERE cash_session_id=c.id AND voided_at IS NULL)
    WHERE c.id=$1 AND c.closed_at IS NOT NULL`, [sessionId]);
}
app.patch("/api/admin/sales/:id/payment-method",auth,adminOnly,async(req,res,next)=>{
 const client=await pool.connect();
 try{
  const id=Number(req.params.id),method=String(req.body.paymentMethod||"");
  if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Transazione non valida."});
  if(!["Contanti","POS"].includes(method))return res.status(400).json({error:"Si può scegliere solo Contanti o POS."});
  await client.query("BEGIN");
  const sale=await client.query("SELECT id,cash_session_id,payment_method FROM sales WHERE id=$1 AND voided_at IS NULL FOR UPDATE",[id]);
  if(!sale.rowCount){await client.query("ROLLBACK");return res.status(404).json({error:"Transazione non trovata o già annullata."});}
  // Gli omaggi Staff hanno totale 0 e scalano il limite per cassa: non si convertono né da né verso Staff.
  if(sale.rows[0].payment_method==="Staff"){await client.query("ROLLBACK");return res.status(409).json({error:"Un omaggio Staff non può cambiare modalità di pagamento."});}
  await client.query("UPDATE sales SET payment_method=$2,cash_received=CASE WHEN $2='Contanti' THEN total ELSE 0 END,cash_change=0 WHERE id=$1",[id,method]);
  await recalcClosedSessionTotals(client,sale.rows[0].cash_session_id);
  await client.query("COMMIT");
  res.json({ok:true});
 }catch(err){await client.query("ROLLBACK").catch(()=>{});next(err);}
 finally{client.release();}
});
app.post("/api/sales/:id/void", auth, cashierOnly, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Transazione non valida." });
    const reason = String(req.body.reason || "").trim().slice(0,200);
    if (reason.length < 3) return res.status(400).json({ error: "Il motivo dell'annullamento è obbligatorio (almeno 3 caratteri)." });
    const owner = req.user.role === "admin" ? "" : "AND user_id=$2";
    const kind = await client.query("SELECT payment_method FROM sales WHERE id=$1", [id]);
    if (kind.rowCount && kind.rows[0].payment_method === "Staff") return res.status(409).json({ error: "Gli omaggi Staff non si possono annullare." });
    await client.query("BEGIN");
    const r = await client.query("UPDATE sales SET voided_at=NOW(),voided_by=$2,void_reason=$3 WHERE id=$1 AND voided_at IS NULL " + owner + " RETURNING id,cash_session_id", [id,req.user.id,reason]);
    if (!r.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Transazione non trovata, già annullata o non appartenente al tuo account." });
    }
    // Una vendita annullata rimette in magazzino i prodotti venduti.
    await client.query(`
      UPDATE products p SET stock = p.stock + x.q
      FROM (SELECT product_id, SUM(quantity)::int AS q FROM sale_items WHERE sale_id=$1 AND product_id IS NOT NULL GROUP BY product_id) x
      WHERE p.id = x.product_id
    `, [id]);
    await recalcClosedSessionTotals(client, r.rows[0].cash_session_id);
    await client.query("COMMIT");
    res.json({ ok:true });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    next(err);
  } finally { client.release(); }
});
app.get("/api/reports/:id.pdf", auth, reportReader, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Cassa non valida." });
    const params = [id];
    let ownerFilter = "";
    if (req.user.role === "operatore") { params.push(req.user.id); ownerFilter = "AND s.user_id=$2"; }

    const sessionResult = await pool.query(`
      SELECT c.id,c.opened_at,c.closed_at,c.opening_fund,c.closing_cash,c.closing_pos,
        (SELECT COUNT(*) FROM cash_sessions c2
         WHERE (c2.opened_at AT TIME ZONE 'Europe/Rome')::date=(c.opened_at AT TIME ZONE 'Europe/Rome')::date
         AND (c2.opened_at,c2.id)<=(c.opened_at,c.id))::int AS daily_number,
        opener.username AS opened_by_name,closer.username AS closed_by_name
      FROM cash_sessions c
      LEFT JOIN app_users opener ON opener.id=c.opened_by
      LEFT JOIN app_users closer ON closer.id=c.closed_by
      WHERE c.id=$1
    `, [id]);
    if (!sessionResult.rowCount) return res.status(404).json({ error: "Cassa non trovata." });

    const salesResult = await pool.query(`
      SELECT s.id,s.created_at,s.payment_method,s.total,s.voided_at,s.void_reason,u.username
      FROM sales s JOIN app_users u ON u.id=s.user_id
      WHERE s.cash_session_id=$1 ` + ownerFilter + `
      ORDER BY s.created_at,s.id
    `, params);
    const itemsResult = await pool.query(`
      SELECT s.id AS sale_id,s.voided_at,si.product_code,si.product_name,si.quantity,
        si.unit_price,si.discount_percent,si.discount_reason,
        (si.unit_price*si.quantity) AS gross_total,
        (si.unit_price*si.quantity*si.discount_percent/100) AS discount_total,
        (si.unit_price*si.quantity*(1-si.discount_percent/100)) AS net_total
      FROM sales s JOIN sale_items si ON si.sale_id=s.id
      WHERE s.cash_session_id=$1 ` + ownerFilter + `
      ORDER BY s.created_at,s.id,si.id
    `, params);

    const cash = sessionResult.rows[0];
    const sales = salesResult.rows;
    const valid = sales.filter(x => !x.voided_at);
    const voided = sales.filter(x => x.voided_at);
    const validItems = itemsResult.rows.filter(x => !x.voided_at);
    const euro = value => new Intl.NumberFormat("it-IT",{style:"currency",currency:"EUR"}).format(Number(value || 0));
    const date = value => value ? new Date(value).toLocaleString("it-IT",{timeZone:"Europe/Rome"}) : "—";
    const money = value => Number(value || 0);
    const sum = (list,key) => list.reduce((v,x)=>v+money(x[key]),0);
    const total = sum(valid,"total");
    const cashSales = valid.filter(x=>x.payment_method==="Contanti");
    const posSales = valid.filter(x=>x.payment_method==="POS");
    const noiSales = valid.filter(x=>x.payment_method==="Staff");
    const cashTotal = sum(cashSales,"total");
    const posTotal = sum(posSales,"total");
    const grossTotal = sum(validItems,"gross_total");
    const discountTotal = sum(validItems,"discount_total");
    const openingFund = money(cash.opening_fund);
    const closingCashSales = cash.closed_at ? money(cash.closing_cash) : cashTotal;
    const closingPosSales = cash.closed_at ? money(cash.closing_pos) : posTotal;
    const expectedCash = openingFund + closingCashSales;
    const avgTicket = valid.length ? total / valid.length : 0;

    const productMap = new Map();
    for (const item of validItems) {
      const key = String(item.product_code || "") + "|" + item.product_name;
      const p = productMap.get(key) || {code:item.product_code,name:item.product_name,quantity:0,gross:0,discount:0,net:0};
      p.quantity += Number(item.quantity);
      p.gross += money(item.gross_total);
      p.discount += money(item.discount_total);
      p.net += money(item.net_total);
      productMap.set(key,p);
    }
    const productRows = Array.from(productMap.values()).sort((a,b)=>b.quantity-a.quantity || a.name.localeCompare(b.name,"it"));
    const byCashier = new Map();
    for (const sale of valid) {
      const v = byCashier.get(sale.username) || {count:0,total:0,cash:0,pos:0};
      v.count++;
      v.total += money(sale.total);
      if (sale.payment_method==="Contanti") v.cash += money(sale.total);
      else if (sale.payment_method==="POS") v.pos += money(sale.total);
      byCashier.set(sale.username,v);
    }
    const itemsBySale = new Map();
    for (const item of itemsResult.rows) {
      if (!itemsBySale.has(String(item.sale_id))) itemsBySale.set(String(item.sale_id),[]);
      itemsBySale.get(String(item.sale_id)).push(item);
    }

    const doc = new PDFDocument({
      size:"A4",margin:42,bufferPages:true,
      info:{Title:"Resoconto cassa #" + cash.daily_number + " - " + new Date(cash.opened_at).toLocaleDateString("it-IT"),Author:"Cinematta POS"}
    });
    res.setHeader("Content-Type","application/pdf");
    res.setHeader("Content-Disposition",'attachment; filename="resoconto-cassa-' + id + '.pdf"');
    doc.pipe(res);

    const left=42, right=553, width=511;
    const navy="#172B46", muted="#5C6878", line="#D7DEE6", pale="#F2F5F8", paleBlue="#EAF0F6", red="#A83232";
    const rule=y=>doc.moveTo(left,y).lineTo(right,y).lineWidth(.65).strokeColor(line).stroke();
    const ensure=height=>{if(doc.y+height>748) doc.addPage();};
    const section=label=>{
      ensure(35);
      doc.moveDown(.45);
      doc.font("Helvetica-Bold").fontSize(11).fillColor(navy).text(label,left,doc.y,{width});
      rule(doc.y+5);
      doc.y+=17;
    };
    const cell=(value,x,y,w,opts={})=>{
      doc.font(opts.bold?"Helvetica-Bold":"Helvetica").fontSize(opts.size||8).fillColor(opts.color||"#263445")
        .text(String(value==null?"—":value),x,y,{width:w,align:opts.align||"left",lineBreak:false,ellipsis:true});
    };
    const tableHeader=(labels,widths)=>{
      ensure(25);
      const y=doc.y;
      doc.rect(left,y,width,21).fill(navy);
      let x=left;
      labels.forEach((label,i)=>{cell(label,x+5,y+6,widths[i]-10,{bold:true,size:7,color:"#FFFFFF",align:i===0?"left":"right"});x+=widths[i];});
      doc.y=y+25;
    };
    const tableRow=(values,widths,opts={})=>{
      const h=opts.height||22;
      ensure(h+3);
      const y=doc.y;
      if(opts.fill) doc.rect(left,y,width,h).fill(opts.fill);
      let x=left;
      values.forEach((value,i)=>{cell(value,x+5,y+6,widths[i]-10,{bold:!!opts.bold,size:opts.size||7.5,color:opts.color,align:i===0?"left":"right"});x+=widths[i];});
      doc.y=y+h;
      if(opts.rule!==false) rule(doc.y);
    };
    const keyValue=(label,value,x,y,w)=>{
      doc.roundedRect(x,y,w,34,3).fill(pale);
      cell(label.toUpperCase(),x+8,y+6,w-16,{size:6.8,color:muted});
      cell(value,x+8,y+18,w-16,{size:9,bold:true,color:navy});
    };

    doc.rect(0,0,595,88).fill(navy);
    const brandLogo = await getBrandLogoBuffer();
    if (brandLogo) {
      try { doc.image(brandLogo,left,10,{fit:[76,68]}); }
      catch (err) { console.warn("Logo PDF ignorato:", err.message); }
    }
    const headingLeft = brandLogo ? left+88 : left;
    doc.fillColor("#FFFFFF").font("Helvetica-Bold").fontSize(19).text("CINEMATTA POS",headingLeft,19);
    doc.font("Helvetica").fontSize(10).fillColor("#E0E8F1").text("RESOCONTO DI CASSA",headingLeft,46);
    doc.font("Helvetica-Bold").fontSize(15).fillColor("#FFFFFF").text("CASSA #" + cash.daily_number,390,27,{width:163,align:"right"});
    doc.y=104;
    doc.font("Helvetica-Bold").fontSize(15).fillColor(navy).text("Resoconto di Cassa",left,doc.y);
    doc.moveDown(.25);
    doc.font("Helvetica").fontSize(8).fillColor(muted).text("Generato il " + date(new Date()),left,doc.y);
    doc.moveDown(.7);

    section("Dati della sessione");
    const meta=[
      ["Data apertura",date(cash.opened_at)],
      ["Data chiusura",cash.closed_at?date(cash.closed_at):"Cassa ancora aperta"],
      ["Cassiere apertura",cash.opened_by_name||"Non registrato"],
      ["Cassiere chiusura",cash.closed_by_name||"—"],
      ["Fondo cassa iniziale",euro(openingFund)],
      ["Durata sessione",cash.closed_at?Math.max(0,Math.round((new Date(cash.closed_at)-new Date(cash.opened_at))/60000))+" minuti":"In corso"]
    ];
    for(let i=0;i<meta.length;i+=2){
      const y=doc.y;
      keyValue(meta[i][0],meta[i][1],left,y,250);
      if(meta[i+1]) keyValue(meta[i+1][0],meta[i+1][1],left+261,y,250);
      doc.y=y+40;
    }

    section("Riepilogo");
    const summary=[
      ["Fondo iniziale",euro(openingFund)],
      ["Incasso contanti",euro(cashTotal)],
      ["Incasso POS",euro(posTotal)],
      ["Incasso totale",euro(total)],
      ["Sconti concessi",euro(discountTotal)],
      ["Fondo contanti previsto",euro(expectedCash)],
      ["Transazioni valide",String(valid.length)],
      ["Transazioni annullate",String(voided.length)],
      ["Scontrino medio",euro(avgTicket)]
    ];
    const sumW=width/3;
    for(let i=0;i<summary.length;i+=3){
      const y=doc.y;
      for(let j=0;j<3;j++) if(summary[i+j]) keyValue(summary[i+j][0],summary[i+j][1],left+j*(sumW+0.5),y,sumW-5);
      doc.y=y+40;
    }
    doc.font("Helvetica").fontSize(7).fillColor(muted).text("Il fondo contanti previsto è calcolato sommando il fondo iniziale agli incassi in contanti registrati; non rappresenta una verifica fisica del denaro presente.",left,doc.y,{width});
    doc.moveDown(.5);

    section("Prodotti venduti");
    if(!productRows.length) {
      doc.font("Helvetica").fontSize(8).fillColor(muted).text("Nessun prodotto venduto.",left,doc.y);
      doc.moveDown();
    } else {
      const widths=[155,52,76,72,76,80];
      tableHeader(["Articolo","Quantità","Prezzo medio","Lordo","Sconti","Incasso"],widths);
      for(const p of productRows){
        const avg=p.quantity?p.gross/p.quantity:0;
        tableRow([p.name,String(p.quantity),euro(avg),euro(p.gross),euro(p.discount),euro(p.net)],widths);
      }
      tableRow(["TOTALE",String(validItems.reduce((v,x)=>v+Number(x.quantity),0)),"",euro(grossTotal),euro(discountTotal),euro(total)],widths,{bold:true,fill:paleBlue,height:24});
    }

    section("Riepilogo per metodo di pagamento");
    const payWidths=[150,120,120,121];
    tableHeader(["Metodo","Transazioni","Incasso","Incidenza"],payWidths);
    const pct=v=>total?((v/total)*100).toLocaleString("it-IT",{maximumFractionDigits:1})+"%":"0%";
    tableRow(["Contanti",String(cashSales.length),euro(cashTotal),pct(cashTotal)],payWidths);
    tableRow(["POS",String(posSales.length),euro(posTotal),pct(posTotal)],payWidths);
    tableRow(["Staff (omaggi)",String(noiSales.length),euro(0),pct(0)],payWidths);
    tableRow(["TOTALE",String(valid.length),euro(total),pct(total)],payWidths,{bold:true,fill:paleBlue,height:24});

    section("Riepilogo per cassiere");
    if(!byCashier.size) doc.font("Helvetica").fontSize(8).fillColor(muted).text("Nessuna transazione valida.",left,doc.y);
    else {
      const widths=[150,100,100,80,81];
      tableHeader(["Cassiere","Transazioni","Incasso","Contanti","POS"],widths);
      for(const [username,v] of byCashier) tableRow([username,String(v.count),euro(v.total),euro(v.cash),euro(v.pos)],widths);
    }

    section("Dettaglio transazioni");
    if(!sales.length) {
      doc.font("Helvetica").fontSize(8).fillColor(muted).text("Nessuna transazione registrata.",left,doc.y);
    }
    for(const sale of sales){
      const saleItems=itemsBySale.get(String(sale.id))||[];
      const cancelled=!!sale.voided_at;
      ensure(75);
      const y=doc.y;
      doc.roundedRect(left,y,width,Math.max(62,48+saleItems.length*15+(cancelled?18:0)),3).fill(cancelled?"#FFF1F0":pale);
      cell("TRANSAZIONE #" + sale.id,left+9,y+8,170,{bold:true,size:9,color:cancelled?red:navy});
      cell(date(sale.created_at),left+180,y+9,205,{size:7.5,color:muted});
      cell(sale.payment_method,left+390,y+8,110,{bold:true,size:8,align:"right"});
      cell("Cassiere: " + sale.username,left+9,y+25,245,{size:7.5});
      cell("Totale: " + euro(sale.total),left+260,y+25,240,{bold:true,size:8,align:"right"});
      let iy=y+43;
      for(const item of saleItems){
        const lineLabel=item.product_name+" · "+item.quantity+" × "+euro(item.unit_price)+" · sconto "+money(item.discount_percent).toLocaleString("it-IT")+"%"+(item.discount_percent>0?" · motivo: "+(item.discount_reason||"Non indicato"):"");
        cell(lineLabel,left+14,iy,365,{size:7,color:"#39485A"});
        cell(euro(item.net_total),left+390,iy,105,{size:7,bold:true,align:"right"});
        iy+=15;
      }
      if(cancelled) {
        cell("ANNULLATA il " + date(sale.voided_at) + " · Motivo: " + (sale.void_reason||"Non specificato"),left+9,iy+2,width-18,{bold:true,size:7,color:red});
        iy+=17;
      }
      doc.y=Math.max(iy+7,y+62);
      rule(doc.y-3);
    }

    section("Controllo di chiusura");
    const closeRows=[
      ["Contanti registrati alla chiusura",cash.closed_at?euro(closingCashSales):"Cassa ancora aperta"],
      ["POS registrato alla chiusura",cash.closed_at?euro(closingPosSales):"Cassa ancora aperta"],
      ["Fondo contanti previsto (fondo iniziale + contanti)",euro(expectedCash)],
      ["Incasso complessivo registrato",euro(total)]
    ];
    for(const row of closeRows){
      ensure(19);
      cell(row[0],left,doc.y,width-130,{size:8});
      cell(row[1],left+width-125,doc.y,125,{size:8,bold:true,align:"right"});
      doc.y+=16;
    }

    const range=doc.bufferedPageRange();
    for(let i=0;i<range.count;i++){
      doc.switchToPage(range.start+i);
      doc.moveTo(left,780).lineTo(right,780).lineWidth(.6).strokeColor(line).stroke();
      doc.fillColor(muted).font("Helvetica").fontSize(7).text("Cinematta POS · Cassa #" + cash.daily_number + " · " + new Date(cash.opened_at).toLocaleDateString("it-IT"),left,788,{width:350});
      doc.text("Pagina " + (i+1) + " di " + range.count,left+350,788,{width:161,align:"right"});
    }
    doc.end();
  } catch(err) { next(err); }
});
app.get("/api/reports/:id.csv", auth, reportReader, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Cassa non valida." });
    const params = [id];
    let ownerFilter = "";
    if (req.user.role === "operatore") {
      params.push(req.user.id);
      ownerFilter = "AND s.user_id=$2";
    }
    const r = await pool.query(`
      SELECT s.id AS sale_id,s.created_at,s.payment_method,s.total,
             u.username,si.product_code,si.product_name,si.quantity,si.unit_price,si.discount_percent,si.discount_reason
      FROM sales s
      JOIN sale_items si ON si.sale_id=s.id
      JOIN app_users u ON u.id=s.user_id
      WHERE s.cash_session_id=$1 AND s.voided_at IS NULL ${ownerFilter}
      ORDER BY s.created_at,s.id,si.id
    `, params);
    const session = await pool.query("SELECT id FROM cash_sessions WHERE id=$1", [id]);
    if (!session.rowCount) return res.status(404).json({ error: "Cassa non trovata." });
    const quote = value => '"' + String(value ?? "").replace(/"/g, '""') + '"';
    const rows = [["Vendita","Data","Cassiere","Pagamento","Codice","Prodotto","Quantità","Prezzo unitario","Sconto %","Motivo sconto","Totale riga"]];
    for (const x of r.rows) {
      const lineTotal = Number(x.unit_price) * Number(x.quantity) * (1 - Number(x.discount_percent) / 100);
      rows.push([x.sale_id,new Date(x.created_at).toISOString(),x.username,x.payment_method,x.product_code,x.product_name,x.quantity,x.unit_price,x.discount_percent,x.discount_reason,lineTotal.toFixed(2)]);
    }
    const csv = "\uFEFF" + rows.map(row => row.map(quote).join(";")).join("\r\n");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="resoconto-cassa-${id}.csv"`);
    res.send(csv);
  } catch (err) { next(err); }
});

app.delete("/api/admin/reports/:id", auth, adminOnly, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Cassa non valida." });
    await client.query("BEGIN");
    const session = await client.query("SELECT id,closed_at FROM cash_sessions WHERE id=$1 FOR UPDATE", [id]);
    if (!session.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Resoconto non trovato." }); }
    if (!session.rows[0].closed_at) { await client.query("ROLLBACK"); return res.status(409).json({ error: "Non puoi eliminare una cassa ancora aperta." }); }
    await client.query("DELETE FROM sale_items WHERE sale_id IN (SELECT id FROM sales WHERE cash_session_id=$1)", [id]);
    await client.query("DELETE FROM sales WHERE cash_session_id=$1", [id]);
    await client.query("DELETE FROM cash_sessions WHERE id=$1", [id]);
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (err) { await client.query("ROLLBACK").catch(() => {}); next(err); }
  finally { client.release(); }
});

app.get("/api/admin/users", auth, adminOnly, async (req, res, next) => {
  try {
    const r = await pool.query("SELECT id,username,role,active,created_at FROM app_users WHERE deleted_at IS NULL ORDER BY created_at DESC");
    res.json({ users: r.rows });
  } catch (err) { next(err); }
});
app.post("/api/admin/users", auth, adminOnly, async (req, res, next) => {
  try {
    const username = String(req.body.username || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    const role = ["admin","operatore","resocontista","magazziniere"].includes(req.body.role) ? req.body.role : "operatore";
    if (!/^[a-z0-9._-]{3,32}$/.test(username)) return res.status(400).json({ error: "Username: 3-32 caratteri, lettere, numeri, punto, trattino o underscore." });
    if (password.length < 12) return res.status(400).json({ error: "La password deve avere almeno 12 caratteri." });
    const hash = await bcrypt.hash(password, 12);
    await pool.query("INSERT INTO app_users(username,password_hash,role) VALUES($1,$2,$3)", [username, hash, role]);
    res.status(201).json({ ok: true });
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ error: "Username già esistente." });
    next(err);
  }
});
app.patch("/api/admin/users/:id", auth, adminOnly, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const active = Boolean(req.body.active);
    if (id === req.user.id && !active) return res.status(400).json({ error: "Non puoi disattivare il tuo account mentre lo stai usando." });
    const r = await pool.query("UPDATE app_users SET active=$2 WHERE id=$1 AND deleted_at IS NULL RETURNING id", [id, active]);
    if (!r.rowCount) return res.status(404).json({ error: "Account non trovato." });
    if (!active) await pool.query("DELETE FROM user_sessions WHERE user_id=$1", [id]);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

app.delete("/api/admin/users/:id",auth,adminOnly,async(req,res,next)=>{
 try{
  const id=Number(req.params.id);
  if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Account non valido."});
  if(id===req.user.id)return res.status(400).json({error:"Non puoi eliminare il tuo account mentre lo stai usando."});
  const r=await pool.query("UPDATE app_users SET deleted_at=NOW(),active=FALSE WHERE id=$1 AND deleted_at IS NULL AND active=FALSE RETURNING id",[id]);
  if(!r.rowCount){
    const check=await pool.query("SELECT active,deleted_at FROM app_users WHERE id=$1",[id]);
    if(!check.rowCount||check.rows[0].deleted_at)return res.status(404).json({error:"Account non trovato."});
    return res.status(409).json({error:"Per eliminare un account devi prima disattivarlo."});
  }
  await pool.query("DELETE FROM user_sessions WHERE user_id=$1",[id]);
  res.json({ok:true});
 }catch(err){next(err);}
});
app.patch("/api/admin/users/:id/password",auth,adminOnly,async(req,res,next)=>{
 try{
  const id=Number(req.params.id),password=String(req.body.newPassword||"");
  if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Account non valido."});
  if(password.length<12)return res.status(400).json({error:"La nuova password deve avere almeno 12 caratteri."});
  const hash=await bcrypt.hash(password,12);
  const r=await pool.query("UPDATE app_users SET password_hash=$2 WHERE id=$1 AND deleted_at IS NULL RETURNING id",[id,hash]);
  if(!r.rowCount)return res.status(404).json({error:"Account non trovato."});
  await pool.query("DELETE FROM user_sessions WHERE user_id=$1",[id]);
  res.json({ok:true});
 }catch(err){next(err);}
});

app.get("/api/admin/cash-sessions", auth, adminOnly, async (req, res, next) => {
  try {
    const r = await pool.query(`
      SELECT c.id,c.opened_at,c.closed_at,c.opening_fund,c.closing_cash,c.closing_pos,
              (SELECT COUNT(*) FROM cash_sessions c2 WHERE (c2.opened_at AT TIME ZONE 'Europe/Rome')::date = (c.opened_at AT TIME ZONE 'Europe/Rome')::date AND (c2.opened_at,c2.id) <= (c.opened_at,c.id))::int AS daily_number,
             COALESCE(SUM(s.total) FILTER (WHERE s.voided_at IS NULL),0)::numeric(12,2) AS revenue,
             COUNT(s.id) FILTER (WHERE s.voided_at IS NULL)::int AS transactions,
             opener.username AS opened_by_name, closer.username AS closed_by_name
      FROM cash_sessions c
      LEFT JOIN sales s ON s.cash_session_id=c.id
      LEFT JOIN app_users opener ON opener.id=c.opened_by
      LEFT JOIN app_users closer ON closer.id=c.closed_by
      GROUP BY c.id,opener.username,closer.username
      ORDER BY c.id DESC LIMIT 100
    `);
    res.json({ cashSessions: r.rows });
  } catch (err) { next(err); }
});

// ---- Magazzino ----
// Consultazione: admin, resocontista (sola lettura) e magazziniere. Modifiche: solo admin e magazziniere.
function warehouseReader(req, res, next) {
  if (!["admin", "resocontista", "magazziniere"].includes(req.user.role)) return roleDenied(res);
  next();
}
function warehouseManager(req, res, next) {
  if (!["admin", "magazziniere"].includes(req.user.role)) return roleDenied(res);
  next();
}
app.post("/api/expired-products", auth, (req,res,next) => ["admin","operatore"].includes(req.user.role) ? next() : roleDenied(res), async (req, res, next) => {
  try {
    const code = String(req.body.code || "").trim();
    const quantity = Number(req.body.quantity);
    if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 1000000) {
      return res.status(400).json({ error: "Inserisci una quantità intera positiva." });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const product = await client.query("SELECT code,name,stock FROM products WHERE code=$1 AND active=TRUE FOR UPDATE", [code]);
      if (!product.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Prodotto non trovato o non attivo." }); }
      if (quantity > product.rows[0].stock) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: `Puoi segnalare al massimo ${product.rows[0].stock} pezzi: disponibilità attuale.` });
      }
      await client.query(
        "INSERT INTO expired_product_reports(product_code,product_name,quantity,reported_by) VALUES($1,$2,$3,$4)",
        [product.rows[0].code, product.rows[0].name, quantity, req.user.id]
      );
      await client.query("COMMIT");
      res.status(201).json({ ok: true });
    } catch (err) { await client.query("ROLLBACK"); throw err; }
    finally { client.release(); }
  } catch (err) { next(err); }
});

app.get("/api/expired-products", auth, warehouseReader, async (req, res, next) => {
  try {
    const r = await pool.query(`
      SELECT e.id,e.product_code,e.product_name,e.quantity,e.reported_at,u.username AS reported_by_name
      FROM expired_product_reports e LEFT JOIN app_users u ON u.id=e.reported_by
      WHERE e.resolved_at IS NULL ORDER BY e.reported_at DESC
    `);
    res.json({ reports: r.rows });
  } catch (err) { next(err); }
});

app.post("/api/expired-products/:id/resolve", auth, warehouseManager, async (req, res, next) => {
  try {
    const r = await pool.query(
      "UPDATE expired_product_reports SET resolved_at=NOW(),resolved_by=$2 WHERE id=$1 AND resolved_at IS NULL RETURNING id",
      [req.params.id, req.user.id]
    );
    if (!r.rowCount) return res.status(404).json({ error: "Segnalazione già gestita o non trovata." });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

app.get("/api/admin/warehouse", auth, warehouseReader, async (req, res, next) => {
  try {
    const r = await pool.query("SELECT code,name,price,category,stock,active,staff_gift_allowed FROM products ORDER BY category, name");
    res.json({ products: r.rows.map(p => ({ ...p, price: Number(p.price), staffGiftAllowed: p.staff_gift_allowed !== false })) });
  } catch (err) { next(err); }
});

app.post("/api/admin/warehouse/products", auth, warehouseManager, async (req, res, next) => {
  try {
    const code = String(req.body.code || "").trim();
    const name = String(req.body.name || "").trim();
    const category = String(req.body.category || "").trim();
    const price = Number(String(req.body.price ?? "").replace(",", "."));
    const stock = req.body.stock === undefined || req.body.stock === "" ? 0 : Number(req.body.stock);
    if (!/^[A-Za-z0-9._-]{1,40}$/.test(code)) return res.status(400).json({ error: "Codice: 1-40 caratteri tra lettere, numeri, punto, trattino o underscore." });
    if (!name || name.length > 60) return res.status(400).json({ error: "Il nome è obbligatorio (max 60 caratteri)." });
    if (!category || category.length > 30) return res.status(400).json({ error: "La categoria è obbligatoria (max 30 caratteri)." });
    if (!Number.isFinite(price) || price < 0 || price > 10000) return res.status(400).json({ error: "Prezzo non valido." });
    if (!Number.isInteger(stock) || stock < 0 || stock > 1000000) return res.status(400).json({ error: "Quantità iniziale non valida." });
    await pool.query(
      "INSERT INTO products(code,name,price,category,stock,staff_gift_allowed) VALUES($1,$2,$3,$4,$5,TRUE)",
      [code, name, Math.round((price + Number.EPSILON) * 100) / 100, category, stock]
    );
    await refreshProductCache();
    res.status(201).json({ ok: true });
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ error: "Esiste già un prodotto con questo codice." });
    next(err);
  }
});

// Modifica di un prodotto esistente: nome, codice/barcode, prezzo, categoria, sospensione.
app.patch("/api/admin/warehouse/products/:code", auth, warehouseManager, async (req, res, next) => {
  try {
    const b = req.body || {};
    const sets = [], vals = [req.params.code];
    const add = (col, v) => { vals.push(v); sets.push(col + "=$" + vals.length); };
    if (b.code !== undefined) {
      const code = String(b.code).trim();
      if (!/^[A-Za-z0-9._-]{1,40}$/.test(code)) return res.status(400).json({ error: "Codice: 1-40 caratteri tra lettere, numeri, punto, trattino o underscore." });
      add("code", code);
    }
    if (b.name !== undefined) {
      const name = String(b.name).trim();
      if (!name || name.length > 60) return res.status(400).json({ error: "Il nome è obbligatorio (max 60 caratteri)." });
      add("name", name);
    }
    if (b.category !== undefined) {
      const category = String(b.category).trim();
      if (!category || category.length > 30) return res.status(400).json({ error: "La categoria è obbligatoria (max 30 caratteri)." });
      add("category", category);
    }
    if (b.price !== undefined) {
      const price = Number(String(b.price).replace(",", "."));
      if (!Number.isFinite(price) || price < 0 || price > 10000) return res.status(400).json({ error: "Prezzo non valido." });
      add("price", Math.round((price + Number.EPSILON) * 100) / 100);
    }
    if (b.active !== undefined) add("active", Boolean(b.active));
    if (b.staffGiftAllowed !== undefined) add("staff_gift_allowed", Boolean(b.staffGiftAllowed));
    if (!sets.length) return res.status(400).json({ error: "Nessuna modifica da salvare." });
    const r = await pool.query("UPDATE products SET " + sets.join(",") + " WHERE code=$1 RETURNING code", vals);
    if (!r.rowCount) return res.status(404).json({ error: "Prodotto non trovato." });
    await refreshProductCache();
    res.json({ ok: true, code: r.rows[0].code });
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ error: "Esiste già un prodotto con questo codice." });
    next(err);
  }
});

// Eliminazione definitiva dal catalogo. Lo storico vendite resta intatto (nome e codice sono copiati nelle righe di vendita).
app.delete("/api/admin/warehouse/products/:code", auth, warehouseManager, async (req, res, next) => {
  try {
    const r = await pool.query("DELETE FROM products WHERE code=$1 RETURNING code", [req.params.code]);
    if (!r.rowCount) return res.status(404).json({ error: "Prodotto non trovato." });
    await refreshProductCache();
    res.json({ ok: true });
  } catch (err) { next(err); }
});

app.post("/api/admin/warehouse/stock/bulk", auth, warehouseManager, async (req, res, next) => {
  let client;
  try {
    const changes = req.body.changes;
    if (!Array.isArray(changes) || changes.length < 1 || changes.length > 500) {
      return res.status(400).json({ error: "Elenco variazioni non valido." });
    }
    const seen = new Set();
    for (const item of changes) {
      const code = String(item?.code || "");
      const quantity = Number(item?.quantity);
      if (!code || !Number.isInteger(quantity) || quantity === 0 || Math.abs(quantity) > 1000000 || seen.has(code)) {
        return res.status(400).json({ error: "Una o più variazioni non sono valide oppure un prodotto è ripetuto." });
      }
      seen.add(code);
    }
    client = await pool.connect();
    await client.query("BEGIN");
    const updated = [];
    for (const item of changes) {
      const code = String(item.code);
      const quantity = Number(item.quantity);
      const result = await client.query(
        "UPDATE products SET stock=stock+$2 WHERE code=$1 AND stock+$2>=0 RETURNING code,stock",
        [code, quantity]
      );
      if (!result.rowCount) {
        const exists = await client.query("SELECT stock FROM products WHERE code=$1", [code]);
        if (!exists.rowCount) throw Object.assign(new Error("Prodotto non trovato: " + code), { status: 404 });
        throw Object.assign(new Error("Scorte insufficienti per " + code + ". Disponibili: " + exists.rows[0].stock + "."), { status: 400 });
      }
      updated.push(result.rows[0]);
    }
    await client.query("COMMIT");
    res.json({ ok: true, updated });
  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  } finally {
    if (client) client.release();
  }
});

app.post("/api/admin/warehouse/products/:code/stock", auth, warehouseManager, async (req, res, next) => {
  try {
    const quantity = Number(req.body.quantity);
    if (!Number.isInteger(quantity) || quantity === 0 || Math.abs(quantity) > 1000000) {
      return res.status(400).json({ error: "Inserisci una quantità intera diversa da zero." });
    }
    const r = await pool.query(
      "UPDATE products SET stock = stock + $2 WHERE code=$1 AND stock + $2 >= 0 RETURNING code,stock",
      [req.params.code, quantity]
    );
    if (!r.rowCount) {
      const exists = await pool.query("SELECT stock FROM products WHERE code=$1", [req.params.code]);
      if (!exists.rowCount) return res.status(404).json({ error: "Prodotto non trovato." });
      return res.status(400).json({ error: `Scorte attuali: ${exists.rows[0].stock}. Il risultato non può essere sotto zero.` });
    }
    res.json({ ok: true, stock: r.rows[0].stock });
  } catch (err) { next(err); }
});

app.get("*", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "Errore interno del server." });
});

initDb().then(() => {
  app.listen(PORT, () => console.log(`Cinematta POS attivo sulla porta ${PORT}`));
}).catch(err => {
  console.error("Errore inizializzazione:", err);
  process.exit(1);
});
