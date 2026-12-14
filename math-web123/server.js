// Сервер сайта тестов: отдаёт страницу и хранит результаты учеников.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const LOGIN = process.env.TEACHER_LOGIN || "Кадирова Адиля Рашидовна";
const PASSWORD = process.env.TEACHER_PASSWORD || "qwertyuiop";
const PAGE = path.join(__dirname, "public", "index.html");
const FILE = path.join(__dirname, "data", "results.json");

/* ===== ХРАНИЛИЩЕ: база MongoDB (MONGODB_URI) или файл ===== */
let store;
if (process.env.MONGODB_URI) {
  const { MongoClient } = require("mongodb");
  let connecting = null;
  // подключаемся при первом запросе; после ошибки пробуем заново
  const collection = () => connecting || (connecting = new MongoClient(process.env.MONGODB_URI.trim(), { serverSelectionTimeoutMS: 10000 })
    .connect()
    .then(client => client.db("mathtests").collection("results"))
    .catch(e => { connecting = null; throw e; }));
  store = {
    temporary: false,
    async add(r) {
      await (await collection()).updateOne({ _id: r.id }, { $setOnInsert: r }, { upsert: true });
    },
    async all() {
      return (await collection()).find({}, { projection: { _id: 0 } }).toArray();
    }
  };
  collection().then(() => console.log("MongoDB подключена"), e => console.error("MongoDB не подключается:", e.message));
} else {
  let list = [];
  try {
    list = JSON.parse(fs.readFileSync(FILE, "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") throw e; // повреждённый файл не перезаписываем
  }
  store = {
    temporary: !!process.env.RENDER,
    async add(r) {
      if (list.some(x => x.id === r.id)) return;
      list.push(r);
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      fs.writeFileSync(FILE + ".tmp", JSON.stringify(list));
      fs.renameSync(FILE + ".tmp", FILE);
    },
    async all() { return list; }
  };
  console.log("MONGODB_URI не задан: результаты хранятся в файле data/results.json");
}

/* ===== ПРОВЕРКИ ===== */
// принимаем только правильные данные
function checkResult(r) {
  const right = Number(r && r.right), total = Number(r && r.total);
  const name = String((r && r.name) || "").trim().slice(0, 40);
  if (!name || !/^[a-z0-9]{6,40}$/.test(r.id) || !["5", "6", "8"].includes(String(r.grade)) ||
      !Number.isInteger(right) || !Number.isInteger(total) || total < 1 || total > 30 || right < 0 || right > total) return null;
  const topics = {};
  for (const [key, value] of Object.entries(r.topics || {}).slice(0, 40)) {
    if (Array.isArray(value)) topics[key.slice(0, 100)] = [Number(value[0]) || 0, Number(value[1]) || 0];
  }
  const date = new Date(r.date);
  return {
    id: r.id, name, grade: String(r.grade), topic: String(r.topic || "").slice(0, 100),
    right, total, percent: Math.round(right / total * 100), topics,
    date: (isNaN(date) ? new Date() : date).toISOString()
  };
}
const hash = text => crypto.createHash("sha256").update(String(text)).digest();
const same = (a, b) => crypto.timingSafeEqual(hash(a), hash(b));

// защита от подбора пароля: 10 ошибок за 10 минут
const fails = new Map();
function blocked(ip) {
  const f = fails.get(ip);
  return f && f.count >= 10 && Date.now() - f.since < 600000;
}
function failed(ip) {
  const f = fails.get(ip);
  if (!f || Date.now() - f.since >= 600000) fails.set(ip, { count: 1, since: Date.now() });
  else f.count++;
}

async function api(data, ip) {
  if (data.action === "save") {
    const result = checkResult(data.result);
    if (!result) return { ok: false, error: "Неверные данные" };
    await store.add(result);
    return { ok: true };
  }
  if (data.action === "list") {
    if (blocked(ip)) return { ok: false, error: "Слишком много попыток. Подождите 10 минут." };
    if (!same(data.login, LOGIN) || !same(data.password, PASSWORD)) {
      failed(ip);
      return { ok: false, error: "Неверный логин или пароль" };
    }
    return { ok: true, results: await store.all(), temporary: store.temporary };
  }
  return { ok: false, error: "Неизвестный запрос" };
}

/* ===== СЕРВЕР ===== */
function send(res, status, type, body) {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(body);
}
const json = (res, status, data) => send(res, status, "application/json; charset=utf-8", JSON.stringify(data));

http.createServer((req, res) => {
  const url = req.url.split("?")[0];
  if (req.method === "GET" && (url === "/" || url === "/index.html")) {
    return send(res, 200, "text/html; charset=utf-8", fs.readFileSync(PAGE));
  }
  if (req.method !== "POST" || url !== "/api") return send(res, 404, "text/plain; charset=utf-8", "Страница не найдена");

  const chunks = [];
  let size = 0;
  req.on("data", chunk => {
    size += chunk.length;
    if (size > 20000) return req.destroy();
    chunks.push(chunk);
  });
  req.on("end", async () => {
    let data;
    try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (e) {}
    if (!data || typeof data !== "object") return json(res, 400, { ok: false, error: "Неверный запрос" });
    const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress).split(",")[0];
    try {
      json(res, 200, await api(data, ip));
    } catch (e) {
      console.error(e);
      json(res, 500, { ok: false, error: "Ошибка сервера" });
    }
  });
}).listen(PORT, () => console.log("Сайт запущен на порту " + PORT));
