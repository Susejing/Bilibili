// Bilibili — plugin de Bilibili para Kino v1.7.3
// Integración completa con login real unificado y WBI a prueba de fallos.
// v1.6.5: icono del repo conectado en el manifiesto; track/segments al contrato real
// de Kino (evento con posición y duración, sesión recordada en resolve); subtítulos
// de China convertidos a VTT propio (apiVersion 25) porque "json" no es formato válido.
// v1.6.6: widget de inicio (homeWidget vía enhancements["35"], Kino 0.9.94): hasta 6
// títulos, Continuar viendo con sesión o Anime en tendencia; host de pósters bstarstatic.
// v1.7.0: PANTALLA PROPIA (capability "screen", apiVersion 14): dos pestañas, Inicio
// con carriles (Continuar viendo, Favoritos, Recomendados/Tendencia) y Cuenta con
// sesión visible; la vista es pura y los datos se cargan en screenEvent("open").
// v1.7.1: DIAGNÓSTICO visible en Cuenta (región, sesión y estado de cada fuente con
// su código de error) para cazar la falla del Inicio vacío y del buscador desde el
// teléfono; tendencia de la pantalla con 12 palabras clave para no pasarse de tiempo.
// v1.7.2: el Inicio ya no exige sesión en modo China: sin cookie (o si el feed viene
// vacío) cae al ranking público (el mismo que usaba el Inicio viejo); la búsqueda
// China deja constancia de su último error en el diagnóstico de Cuenta.
// v1.7.3: MD5 PURO EN JS de vuelta (el subtle.digest("MD5") del teléfono no existe:
// sin él la firma WBI callaba y search/type rechazaba; el ranking sí servía porque
// no exige w_rid); búsqueda con respaldos (search/type -> all/v2 -> internacional) y
// estado visible en Cuenta; la pantalla suma las secciones del Inicio viejo (Anime,
// Donghua, Cine, Doramas, AMV, Juegos/Galgames) como carriles.

const API = "https://api.bilibili.com";
const WEB = "https://www.bilibili.com";

const INTL_API = "https://api.bilibili.tv/intl/gateway/web";
const INTL_WEB = "https://www.bilibili.tv";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
const INTL_UA = "Mozilla/5.0 (Linux; Android 13; SM-G998B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Mobile Safari/537.36";
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const SESION_TTL_MS = 30 * 60 * 1000;

// ---------------------------------------------------------------------------
// Utilidades Generales
// ---------------------------------------------------------------------------

function log(...args) { try { kino.log(...args); } catch {} }
function t(es, en) { return String(kino.lang || "es").toLowerCase().startsWith("es") ? es : en; }
function mode() { return String(kino.config.get("region") || "").trim().toLowerCase() === "china" ? "china" : "intl"; }

// Extracción de cookies del texto unificado
function getCookie(name) {
  const cText = String(kino.config.get("cookies_text") || "");
  const match = cText.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
  return match ? decodeURIComponent(match[1]) : "";
}

function sessdata() { return getCookie("SESSDATA"); }
function dedeuserid() { return getCookie("DedeUserID"); }
function biliJct() { return getCookie("bili_jct"); }

function cleanTitle(title) { return String(title || "").replace(/<[^>]+>/g, "").trim(); }
function posterUrl(pic) {
  if (!pic) return undefined;
  if (pic.startsWith("//")) return "https:" + pic;
  if (pic.startsWith("http")) return pic;
  if (pic.startsWith("pic.bstarstatic.com/")) return "https://" + pic;
  return undefined;
}
function decodeJsonText(s) { try { return JSON.parse('"' + s + '"'); } catch { return s; } }

// ---------------------------------------------------------------------------
// Tema Visual y Memoria
// ---------------------------------------------------------------------------

export function theme() { return { primary: "#FB7299", background: "#0E0E0E" }; }

function readCache(key) {
  try {
    const raw = kino.storage.get(key);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (!obj || !Array.isArray(obj.items) || !obj.ts) return null;
    if (Date.now() - obj.ts > CACHE_TTL_MS) return null;
    return obj.items;
  } catch { return null; }
}

// Sesión de reproducción: el último ref resuelto, para track/segments/subtitles
// (el contrato de Kino pasa evento/query, nunca el ref nuestro).
function rememberSesion(ref) {
  try { kino.storage.set("sesionRef", JSON.stringify({ ref: String(ref), ts: Date.now() }), { ttlMs: SESION_TTL_MS }); } catch {}
}
function refDeSesion() {
  try {
    const raw = kino.storage.get("sesionRef");
    if (!raw) return null;
    const o = JSON.parse(raw);
    if (!o || !o.ref || !o.ts) return null;
    if (Date.now() - o.ts > SESION_TTL_MS) return null;
    return String(o.ref);
  } catch { return null; }
}
function esRefInternacional(ref) {
  const s = String(ref || "");
  return s.startsWith("e:") || s.startsWith("v:") || s.startsWith("s:");
}

function writeCache(key, items, cap) {
  try {
    const slim = (items || []).slice(0, cap || 60).map((it) => ({
      id: it.id, ref: it.ref, title: it.title, kind: it.kind || "series",
      poster: it.poster, genres: it.genres, badges: it.badges,
      overview: it.overview ? String(it.overview).slice(0, 300) : undefined,
    }));
    kino.storage.set(key, JSON.stringify({ ts: Date.now(), items: slim }));
  } catch {}
}

function failKeyOf(url) { return url.indexOf("/popular") >= 0 ? "cache:popularFail" : "cache:animeFail"; }
function failRecent(key) {
  try {
    const raw = kino.storage.get(key);
    if (!raw) return false;
    const obj = JSON.parse(raw);
    return !!(obj && obj.ts && Date.now() - obj.ts < 5 * 60 * 1000);
  } catch { return false; }
}
function setFailMarker(key) { try { kino.storage.set(key, JSON.stringify({ ts: Date.now() })); } catch {} }

// ---------------------------------------------------------------------------
// WBI Signature Generator (con Fallback si crypto falla)
// ---------------------------------------------------------------------------

const mixinKeyEncTab = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52];

function getMixinKey(orig) {
  let temp = "";
  for (let i = 0; i < 64; i++) temp += orig[mixinKeyEncTab[i]];
  return temp.slice(0, 32);
}

async function getWbiKeys() {
  const cached = readCache("cache:wbi_keys");
  if (cached && cached.length >= 2) return { img_key: cached[0], sub_key: cached[1] };
  try {
    const navRes = await kino.fetch(API + "/x/web-interface/nav", { headers: { "User-Agent": UA, Referer: WEB + "/" } });
    if (navRes.ok) {
      const navData = navRes.json();
      const wbi_img = navData.data?.wbi_img;
      if (wbi_img) {
        const img_key = wbi_img.img_url.split('/').pop().split('.')[0];
        const sub_key = wbi_img.sub_url.split('/').pop().split('.')[0];
        writeCache("cache:wbi_keys", [img_key, sub_key], 2);
        return { img_key, sub_key };
      }
    }
  } catch (e) { log("Error obteniendo WBI keys:", e.message); }
  return null;
}

// MD5 puro en JS: el sandbox del teléfono NO soporta crypto.subtle.digest("MD5")
// (WebCrypto de Chrome solo tiene SHA). Sin esta implementación propia la firma
// WBI calla y search/type rechaza la petición (el ranking, que no exige w_rid,
// sí servía: por eso el buscador moría y el Inicio no).
const MD5_K = [];
for (let i = 0; i < 64; i++) MD5_K.push(Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296));
const MD5_S = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];

function md5Hex(str) {
  const bytes = new TextEncoder().encode(str);
  const bitLen = bytes.length * 8;
  const padded = new Uint8Array(((((bytes.length + 8) >> 6) + 1) << 6));
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, bitLen >>> 0, true);
  dv.setUint32(padded.length - 4, Math.floor(bitLen / 4294967296), true);
  let a0 = 1732584193, b0 = -271733879, c0 = -1732584194, d0 = 271733878;
  const M = new Int32Array(16);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = dv.getInt32(off + i * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      F = (F + A + MD5_K[i] + M[g]) | 0;
      A = D; D = C; C = B;
      B = (B + ((F << MD5_S[i]) | (F >>> (32 - MD5_S[i])))) | 0;
    }
    a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
  }
  const out = new Uint8Array(16);
  const odv = new DataView(out.buffer);
  odv.setInt32(0, a0, true); odv.setInt32(4, b0, true); odv.setInt32(8, c0, true); odv.setInt32(12, d0, true);
  let hex = "";
  for (let i = 0; i < 16; i++) hex += out[i].toString(16).padStart(2, "0");
  return hex;
}

async function md5(str) {
  return md5Hex(str);
}

async function signWbi(url) {
  try {
    const keys = await getWbiKeys();
    if (!keys) return url;
    const mixin_key = getMixinKey(keys.img_key + keys.sub_key);
    const wts = Math.round(Date.now() / 1000);
    
    const urlObj = new URL(url);
    const params = new URLSearchParams(urlObj.search);
    params.set("wts", wts);
    
    const sortedParams = Array.from(params.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    const query = sortedParams.map(([key, value]) => {
      const cleanValue = String(value).replace(/[!'()*]/g, "");
      return `${encodeURIComponent(key)}=${encodeURIComponent(cleanValue)}`;
    }).join("&");

    const w_rid = await md5(query + mixin_key);
    params.set("w_rid", w_rid);
    return urlObj.origin + urlObj.pathname + "?" + params.toString();
  } catch (e) {
    log("Firma WBI falló, usando URL original:", e.message);
    return url; // Fallback para no romper el catálogo
  }
}

// ---------------------------------------------------------------------------
// Modo China - Autenticación
// ---------------------------------------------------------------------------

let buvidCache = null;

async function ensureBuvid() {
  if (buvidCache) return buvidCache;
  try {
    const saved = kino.storage.get("buvid");
    if (saved && saved.b3) { buvidCache = saved; return buvidCache; }
  } catch {}
  try {
    const r = await kino.fetch(API + "/x/frontend/finger/spi", { headers: { "User-Agent": UA, Referer: WEB + "/", Origin: WEB }, timeoutMs: 12000 });
    if (r.ok) {
      const data = r.json();
      if (data && data.code === 0 && data.data) {
        buvidCache = { b3: data.data.b_3 || data.data.buvid3 || "", b4: data.data.b_4 || data.data.buvid4 || "" };
        try { kino.storage.set("buvid", buvidCache); } catch {}
        return buvidCache;
      }
    }
  } catch (e) { log("buvid", e && e.message); }
  const rand = () => "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const n = (Math.random() * 16) | 0; const v = c === "x" ? n : (n & 0x3) | 0x8; return v.toString(16);
  });
  buvidCache = { b3: rand() + "infoc", b4: rand() };
  try { kino.storage.set("buvid", buvidCache); } catch {}
  return buvidCache;
}

function cookieHeader() {
  const parts = [];
  const sd = sessdata(); const du = dedeuserid(); const jct = biliJct();
  
  if (sd) parts.push("SESSDATA=" + sd);
  if (du) parts.push("DedeUserID=" + du);
  if (jct) parts.push("bili_jct=" + jct);
  
  if (buvidCache) {
    if (buvidCache.b3) parts.push("buvid3=" + buvidCache.b3);
    if (buvidCache.b4) parts.push("buvid4=" + buvidCache.b4);
  }
  return parts.length ? parts.join("; ") : undefined;
}

function baseHeaders(extra) {
  const h = { "User-Agent": UA, Referer: WEB + "/", Origin: WEB };
  const ck = cookieHeader();
  if (ck) h.Cookie = ck;
  if (extra) { for (const k in extra) h[k] = extra[k]; }
  return h;
}

async function getJson(url, retry = true) {
  await ensureBuvid();
  const signedUrl = await signWbi(url); 
  
  const r = await kino.fetch(signedUrl, { headers: baseHeaders(), cookies: true, timeoutMs: 20000 });

  if (!r.ok) {
    if (r.status === 412) {
      if (retry) {
        await new Promise(res => setTimeout(res, 2000));
        return getJson(url, false);
      }
      throw kino.error("unavailable", "HTTP 412", { userMessage: t("Bilibili bloqueó la petición (412). Verifica tu cuenta o usa VPN.", "Bilibili blocked the request (412). Verify your account or use VPN.") });
    }
    throw kino.error("unavailable", "HTTP " + r.status, { userMessage: t("Bilibili no respondió.", "Bilibili did not respond.") });
  }

  const text = r.text();
  if (text.trim().startsWith("<")) throw kino.error("unavailable", "blocked", { userMessage: t("Bilibili bloqueó la petición.", "Bilibili blocked the request.") });

  let data;
  try { data = JSON.parse(text); } catch { throw kino.error("unavailable", "bad json", { userMessage: t("Respuesta inválida de Bilibili.", "Invalid Bilibili response.") }); }

  if (data.code !== 0 && data.code !== undefined) {
    const msg = data.message || String(data.code);
    if (data.code === -412 || data.code === 412) {
      if (retry) {
         await new Promise(res => setTimeout(res, 2000));
         return getJson(url, false);
      }
      throw kino.error("unavailable", msg, { userMessage: t("Bilibili bloqueó el stream (412).", "Bilibili blocked the stream (412).") });
    }
    throw kino.error("unavailable", msg, { userMessage: "Bilibili: " + msg });
  }
  return data;
}

function toVideoItem(v) {
  return {
    id: String(v.bvid || v.aid), ref: v.bvid || ("av" + v.aid), title: cleanTitle(v.title),
    kind: "movie", poster: posterUrl(v.pic), year: v.pubdate ? String(new Date(v.pubdate * 1000).getFullYear()) : undefined,
    overview: cleanTitle(v.description || v.desc || "").slice(0, 300),
  };
}

// ---------------------------------------------------------------------------
// Acción: Vincular Cuenta y Verificar Cuenta
// ---------------------------------------------------------------------------

export async function action(key) {
  if (key === "link_account") {
    if (!kino.visualBrowser?.available) return { message: t("Navegador no disponible.", "Browser not available.") };

    const r = await kino.visualBrowser.open({
      url: "https://passport.bilibili.com/login",
      title: t("Iniciar sesión en Bilibili", "Login to Bilibili"),
      userAgent: "browser",
      doneWhen: { urlMatches: "*www.bilibili.com*" },
      collect: {
        cookie: "cookies_text"
      },
      timeoutMs: 600000,
    });

    if (r.status === "done" && r.stored) {
      return { message: t("¡Sesión completa vinculada!", "Full session linked!") };
    } else if (r.status === "closed") {
      return { message: t("Inicio de sesión cancelado.", "Login cancelled.") };
    } else {
      return { message: t("No se pudo vincular. Inténtalo de nuevo.", "Could not link. Try again.") };
    }
  }

  if (key === "verify_account") {
    if (!sessdata()) return { message: t("Primero debes vincular tu cuenta.", "You must link your account first.") };
    
    try {
      const data = await getJson(API + "/x/web-interface/nav");
      if (data.data && data.data.isLogin) {
        const user = data.data;
        return { 
          message: t(
            `✅ Sesión activa:\n👤 Usuario: ${user.uname}\n🆔 UID: ${user.mid}\n⭐ Nivel: ${user.level_info.current_level}`, 
            `✅ Active session:\n👤 User: ${user.uname}\n🆔 UID: ${user.mid}\n⭐ Level: ${user.level_info.current_level}`
          ) 
        };
      } else {
        return { message: t("❌ La sesión no es válida o la cookie expiró. Vuelve a vincular.", "❌ Session is invalid or cookie expired. Re-link.") };
      }
    } catch (e) {
      return { message: t("❌ Error al verificar: ", "❌ Error verifying: ") + e.message };
    }
  }
}

// ---------------------------------------------------------------------------
// Contenido de Usuario (Historial, Favoritos, Recomendados)
// ---------------------------------------------------------------------------

// Diagnóstico: las fuentes registran aquí su último error para la pantalla
const DIAG = {};
const BUSQUEDA_DIAG = { ultima: null }; // último error de la búsqueda China (persistente entre aperturas de la pantalla)
function diagDe(e) {
  return (e && e.code ? String(e.code) : "?") + (e && e.userMessage ? " (" + String(e.userMessage).slice(0, 60) + ")" : "");
}

async function fetchHistory() {
  if (!sessdata()) return [];
  try {
    const data = await getJson(API + "/x/web-interface/history/cursor?ps=20&type=all");
    const list = (data.data && data.data.list) || [];
    return list.map((v) => {
      const bvid = v.history ? v.history.bvid : v.bvid;
      return {
        id: bvid || v.aid, ref: bvid || ("av" + v.aid), title: cleanTitle(v.title),
        kind: "movie", poster: posterUrl(v.cover), overview: t("Visto recientemente · ", "Watched recently · ") + cleanTitle(v.long_title),
      };
    }).filter((i) => i.ref);
  } catch (e) { DIAG.historial = diagDe(e); return []; }
}

async function fetchFavorites() {
  if (!sessdata()) return [];
  try {
    const foldersData = await getJson(API + "/x/v3/fav/folder/created/list-all");
    const folders = (foldersData.data && foldersData.data.list) || [];
    if (!folders.length) return [];
    const mediaId = folders[0].id;
    const itemsData = await getJson(API + "/x/v3/fav/resource/list?media_id=" + mediaId + "&ps=20&pn=1&platform=web");
    const medias = (itemsData.data && itemsData.data.medias) || [];
    return medias.map((v) => ({
      id: v.bvid || v.id, ref: v.bvid || ("av" + v.id), title: cleanTitle(v.title),
      kind: "movie", poster: posterUrl(v.cover), overview: t("De tu colección: ", "From collection: ") + folders[0].title,
    })).filter((i) => i.ref);
  } catch (e) { DIAG.favoritos = diagDe(e); return []; }
}

async function fetchRecommended() {
  if (!sessdata()) return [];
  try {
    const data = await getJson(API + "/x/web-interface/wbi/index/top/feed/rcmd?ps=20&fresh_type=4");
    const items = (data.data && data.data.item) || [];
    return items.map((v) => ({
      id: v.bvid || v.id, ref: v.bvid || ("av" + v.id), title: cleanTitle(v.title),
      kind: "movie", poster: posterUrl(v.pic), overview: v.owner ? t("Por ", "By ") + cleanTitle(v.owner.name) : "",
    })).filter((i) => i.ref);
  } catch (e) { DIAG.recomendados = diagDe(e); return []; }
}

// Ranking público (Populares): no pide sesión, es el que usaba el Inicio viejo.
async function rankingPopulares() {
  try {
    const data = await getJson(API + "/x/web-interface/ranking/v2?rid=0&type=all");
    const list = (data.data && data.data.list) || [];
    return list.map((v) => { const it = toVideoItem(v); delete it.overview; return it; }).filter((i) => i && i.ref);
  } catch (e) { DIAG.ranking = diagDe(e); return []; }
}

// Secciones del Inicio viejo, como carriles de la pantalla (modo China, sin sesión también).
const SECCIONES_CN = [
  { rid: 13, titulo: "🌸 Anime (Bangumi)" },
  { rid: 168, titulo: "🐉 Donghua (Animación China)" },
  { rid: 23, titulo: "🎬 Cine y Películas" },
  { rid: 11, titulo: "📺 Doramas y Series" },
  { rid: 1, titulo: "🎵 AMV y MAD" },
  { rid: 4, titulo: "🎮 Juegos y Galgames" },
];

async function fetchSeccionesChina() {
  const res = await Promise.all(SECCIONES_CN.map(async (s) => {
    try {
      const data = await getJson(API + "/x/web-interface/ranking/v2?rid=" + s.rid + "&type=all");
      const list = (data.data && data.data.list) || [];
      const items = list.map((v) => { const it = toVideoItem(v); delete it.overview; return it; }).filter((i) => i && i.ref);
      return { titulo: s.titulo, items };
    } catch (e) { DIAG["ranking " + s.rid] = diagDe(e); return { titulo: s.titulo, items: [] }; }
  }));
  return res.filter((s) => s.items.length);
}

// ---------------------------------------------------------------------------
// Búsqueda China (Multi-página)
// ---------------------------------------------------------------------------

async function cnSearchType(q) {
  let allItems = [];
  const seen = new Set();
  for (let page = 1; page <= 4; page++) {
    const url = API + "/x/web-interface/search/type?search_type=video&keyword=" + encodeURIComponent(q) + "&page=" + page;
    try {
      const data = await getJson(url);
      const list = data.data?.result || [];
      if (page === 1) BUSQUEDA_DIAG.ultima = null;
      for (const v of list) {
        const item = toVideoItem(v);
        item.title = item.title.replace(/<\/?em[^>]*>/g, "");
        if (item.ref && !seen.has(item.ref)) { seen.add(item.ref); allItems.push(item); }
      }
      if (list.length < 20) break;
    } catch (e) { if (!BUSQUEDA_DIAG.ultima) BUSQUEDA_DIAG.ultima = "página " + page + ": " + diagDe(e); break; }
  }
  return allItems;
}

// Respaldo: búsqueda global de China (módulos por tipo).
async function cnSearchAllV2(q) {
  try {
    const data = await getJson(API + "/x/web-interface/search/all/v2?keyword=" + encodeURIComponent(q));
    const out = [];
    const seen = new Set();
    for (const mod of ((data.data && data.data.result) || [])) {
      if (mod.result_type !== "video") continue;
      for (const v of (mod.data || [])) {
        const item = toVideoItem(v);
        item.title = item.title.replace(/<\/?em[^>]*>/g, "");
        if (item.ref && !seen.has(item.ref)) { seen.add(item.ref); out.push(item); }
      }
    }
    return out;
  } catch (e) { if (!BUSQUEDA_DIAG.ultima) BUSQUEDA_DIAG.ultima = "all/v2: " + diagDe(e); return []; }
}

// Búsqueda China con cadena de respaldos: search/type -> all/v2 -> internacional.
async function cnSearch(q) {
  const porTipo = await cnSearchType(q);
  if (porTipo.length) { BUSQUEDA_DIAG.ultima = null; BUSQUEDA_DIAG.info = "ok " + porTipo.length + " items (search/type)"; return porTipo; }
  const porTodo = await cnSearchAllV2(q);
  if (porTodo.length) { BUSQUEDA_DIAG.ultima = null; BUSQUEDA_DIAG.info = "ok " + porTodo.length + " items (all/v2)"; return porTodo; }
  try {
    const porIntl = await intlSearch(q, null);
    const items = Array.isArray(porIntl) ? porIntl : (porIntl.items || []);
    if (items.length) { BUSQUEDA_DIAG.ultima = null; BUSQUEDA_DIAG.info = "ok " + items.length + " items (intl)"; }
    return items;
  } catch (e) { if (!BUSQUEDA_DIAG.ultima) BUSQUEDA_DIAG.ultima = "intl: " + diagDe(e); return []; }
}

export async function scopedSearch(query, scope) {
  const q = (query.q || "").trim();
  if (!q) return [];
  if (mode() === "china") return cnSearch(q);
  const res = await intlSearch(q, null);
  const items = Array.isArray(res) ? res : res.items || [];
  return scope === "series" ? items.filter((i) => i.kind === "series") : items;
}

async function cnKeywordRow(keyword, title) {
  try {
    const url = API + "/x/web-interface/search/type?search_type=video&keyword=" + encodeURIComponent(keyword);
    const data = await getJson(url);
    const list = data.data?.result || [];
    if (!list.length) return null;
    return { id: "search_" + keyword, title: title, items: list.slice(0, 20).map(toVideoItem), ref: "browse:keyword:" + encodeURIComponent(keyword) };
  } catch (e) { return null; }
}

// ---------------------------------------------------------------------------
// Inicio (Home) China
// ---------------------------------------------------------------------------

async function cnHome() {
  const rows = [];
  if (sessdata()) {
    const [history, favorites, recommended] = await Promise.all([fetchHistory(), fetchFavorites(), fetchRecommended()]);
    if (history.length > 0) rows.push({ id: "continue", title: t("⏱️ Continuar viendo", "⏱️ Continue watching"), items: history });
    if (favorites.length > 0) rows.push({ id: "favs", title: t("❤️ Mis Favoritos", "❤️ My Favorites"), items: favorites });
    if (recommended.length > 0) rows.push({ id: "rec", title: t("✨ Recomendado para ti", "✨ Recommended for you"), items: recommended });
  }

  const urls = [
    { id: "popular", title: t("🔥 Populares", "🔥 Popular"), url: API + "/x/web-interface/ranking/v2?rid=0&type=all" },
    { id: "anime", title: t("🌸 Anime (Bangumi)", "🌸 Anime (Bangumi)"), url: API + "/x/web-interface/ranking/v2?rid=13&type=all" },
    { id: "cinema", title: t("🎬 Cine y Películas", "🎬 Cinema & Movies"), url: API + "/x/web-interface/ranking/v2?rid=23&type=all" },
    { id: "doramas", title: t("📺 Doramas y Series", "📺 Doramas & TV Series"), url: API + "/x/web-interface/ranking/v2?rid=11&type=all" },
    { id: "amv", title: t("🎵 AMV y MAD", "🎵 AMV & MAD"), url: API + "/x/web-interface/ranking/v2?rid=1&type=all" },
    { id: "games", title: t("🎮 Juegos y Galgames", "🎮 Games & Galgames"), url: API + "/x/web-interface/ranking/v2?rid=4&type=all" }
  ];

  const promises = urls.map(async (u) => {
    try {
      const data = await getJson(u.url);
      if (data.data?.list?.length) return { id: u.id, title: u.title, items: data.data.list.slice(0, 20).map(toVideoItem), ref: "browse:rid:" + u.id };
    } catch (e) {}
    return null;
  });

  const donghuaPromise = cnKeywordRow("国创", t("🐉 Donghua (Animación China)", "🐉 Donghua (Chinese Animation)"));
  const generalRows = await Promise.all(promises);
  rows.push(...generalRows.filter((r) => r !== null));
  const donghua = await donghuaPromise;
  if (donghua) rows.push(donghua);
  return rows;
}

// ---------------------------------------------------------------------------
// Resolución y Sincronización de Progreso
// ---------------------------------------------------------------------------

function streamFromPlay(d, realBvid) {
  const headers = baseHeaders({ Referer: WEB + "/video/" + realBvid });
  if (d.durl && d.durl[0] && d.durl[0].url) return { url: d.durl[0].url, headers, mime: "video/mp4" };
  if (d.dash && d.dash.video && d.dash.video.length) {
    const v = d.dash.video.find((x) => x.codecid === 7) || d.dash.video[0];
    const u = v.baseUrl || v.base_url;
    if (u) return { url: u, headers };
  }
  return null;
}

function vttTime(sec) {
  const n = Number(sec) || 0;
  const h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), s = Math.floor(n % 60);
  const ms = Math.round((n - Math.floor(n)) * 1000);
  const p = (x, w) => String(x).padStart(w, "0");
  return p(h, 2) + ":" + p(m, 2) + ":" + p(s, 2) + "." + p(Math.min(ms, 999), 3);
}
function jsonToVtt(data) {
  const rows = Array.isArray(data) ? data : (data && data.body) || [];
  const out = ["WEBVTT", ""];
  for (const r of rows) {
    if (!r) continue;
    const txt = String(r.content || "").replace(/\s+/g, " ").trim();
    if (!txt) continue;
    out.push(vttTime(r.from) + " --> " + vttTime(r.to));
    out.push(txt);
    out.push("");
  }
  return out.length > 3 ? out.join("\n") : "";
}

async function cnSubtitles(bvid, cid) {
  try {
    const data = await getJson(API + "/x/player/v2?bvid=" + bvid + "&cid=" + cid);
    const subs = data.data?.subtitle?.subtitles || [];
    const out = [];
    // Kino solo acepta vtt/srt: traemos el JSON de Bilibili y lo convertimos a VTT propio
    // (apiVersion 25, texto dentro del stream). Máximo 2 pistas para no comer el presupuesto.
    for (const sub of subs.slice(0, 2)) {
      if (!sub.subtitle_url || !sub.lan) continue;
      let u = sub.subtitle_url;
      if (u.startsWith("//")) u = "https:" + u;
      try {
        const r = await kino.fetch(u, { headers: baseHeaders({ Referer: WEB + "/" }), timeoutMs: 8000 });
        if (!r.ok) continue;
        const vtt = jsonToVtt(JSON.parse(r.text()));
        if (vtt) out.push({ lang: sub.lan, format: "vtt", text: vtt });
      } catch (e) {}
    }
    return out;
  } catch (e) { return []; }
}

async function cnResolve(ref) {
  await ensureBuvid();
  const s = String(ref);
  let bvid = s.startsWith("BV") ? s : null;
  let aid = s.startsWith("av") ? s.slice(2) : null;
  if (!bvid && !aid) bvid = s;

  let viewUrl = API + "/x/web-interface/view?";
  if (bvid) viewUrl += "bvid=" + encodeURIComponent(bvid);
  else viewUrl += "aid=" + encodeURIComponent(aid);

  const view = await getJson(viewUrl);
  const vd = view.data;
  if (!vd) throw kino.error("not_found", "no data", { userMessage: t("Video no encontrado.", "Video not found.") });

  const cid = vd.cid;
  const realBvid = vd.bvid;

  const attempts = [
    API + "/x/player/wbi/playurl?bvid=" + encodeURIComponent(realBvid) + "&cid=" + cid + "&qn=64&fnval=1&platform=html5&high_quality=1",
    API + "/x/player/wbi/playurl?bvid=" + encodeURIComponent(realBvid) + "&cid=" + cid + "&qn=32&fnval=1&platform=html5",
    API + "/x/player/wbi/playurl?avid=" + vd.aid + "&cid=" + cid + "&qn=32&fnval=0",
  ];

  let lastErr = null;
  for (const playUrl of attempts) {
    try {
      const play = await getJson(playUrl);
      const stream = streamFromPlay(play.data, realBvid);
      if (stream) {
        try {
          const subs = await cnSubtitles(realBvid, cid);
          if (subs.length) stream.subtitles = subs;
        } catch (subErr) {}
        return stream;
      }
    } catch (e) { lastErr = e; }
  }

  if (lastErr) throw lastErr;
  throw kino.error("unavailable", "no stream", { userMessage: t("No se pudo reproducir.", "Could not play.") });
}

export async function track(event) {
  if (!sessdata() || !biliJct()) return;
  if (String(kino.config.get("trakt_sync") || "true") === "false") return;

  // Contrato real de Kino (apiVersion 7): track(event) con UN evento que trae
  // type/positionMs/durationMs, pero nunca nuestro ref; lo sacamos de la sesión.
  try {
    const ev = event || {};
    const ref = refDeSesion();
    if (!ref || esRefInternacional(ref)) return; // internacional: sin API de progreso por ahora
    const id = ref;

    let sec = 0;
    if (ev.type === "watched") {
      sec = Math.max(1, Math.round((ev.durationMs || 0) / 1000));
    } else {
      const posMs = ev.positionMs || (ev.progress && ev.durationMs ? ev.progress * ev.durationMs : 0);
      sec = Math.round((posMs || 0) / 1000);
    }
    if (!sec || sec < 1) return;

    if (ev.type !== "watched" && ev.type !== "stop") {
      let last = 0;
      try { last = Number(kino.storage.get("lastTrackTs")) || 0; } catch {}
      if (Date.now() - last < 20000) return;
      try { kino.storage.set("lastTrackTs", String(Date.now())); } catch {}
    }

    const view = await getJson(API + "/x/web-interface/view?bvid=" + encodeURIComponent(id));
    const cid = view.data && view.data.cid;
    if (!cid) return;
    const durSec = ev.durationMs ? Math.round(ev.durationMs / 1000) : 0;
    const progress = durSec ? Math.min(sec, durSec) : sec;
    const body = new URLSearchParams({ bvid: id, cid: String(cid), progress: String(progress), csrf: biliJct() });
    await kino.fetch(API + "/x/v2/history/report", { method: "POST", headers: baseHeaders({ "Content-Type": "application/x-www-form-urlencoded" }), body: body.toString() });
  } catch (e) {}
}

// ---------------------------------------------------------------------------
// Modo Internacional (bilibili.tv)
// ---------------------------------------------------------------------------

let intlBuvidCache = null;
function intlBuvid() {
  if (intlBuvidCache) return intlBuvidCache;
  let saved = null; try { saved = kino.storage.get("intlBuvid"); } catch {}
  if (saved && saved.b3) { intlBuvidCache = saved; return intlBuvidCache; }
  const hex = "0123456789abcdef"; const p = [];
  for (let i = 0; i < 32; i++) p.push(hex[(Math.random() * 16) | 0]);
  const uuid = p.slice(0, 8).join("") + "-" + p.slice(8, 12).join("") + "-" + p.slice(12, 16).join("") + "-" + p.slice(16, 20).join("") + "-" + p.slice(20, 32).join("");
  intlBuvidCache = { b3: uuid + "infoc", b4: uuid };
  try { kino.storage.set("intlBuvid", intlBuvidCache); } catch {}
  return intlBuvidCache;
}

function intlHeaders(extra) {
  const b = intlBuvid();
  const h = { "User-Agent": INTL_UA, Referer: INTL_WEB + "/", Origin: INTL_WEB, "Accept-Language": "en-US,en;q=0.9", Cookie: "buvid3=" + b.b3 + "; buvid4=" + b.b4 + "; bstar-web-lang=en" };
  if (extra) { for (const k in extra) h[k] = extra[k]; }
  return h;
}

async function intlJson(url) {
  const r = await kino.fetch(url, { headers: intlHeaders(), timeoutMs: 20000 });
  if (!r.ok) throw kino.error("unavailable", "HTTP " + r.status, { userMessage: t("Bilibili Intl HTTP ", "Bilibili Intl HTTP ") + r.status });
  let data;
  try { data = JSON.parse(r.text()); } catch { throw kino.error("unavailable", "bad json", { userMessage: t("Error.", "Error.") }); }
  if (data.code !== 0) {
    const c = data.code;
    if (c === 10004001) throw kino.error("geo_blocked", "10004001", { userMessage: t("Sin licencia.", "No license.") });
    if ([10004004, 10004005, 10023006].includes(c)) throw kino.error("auth_required", String(c), { userMessage: t("Requiere cuenta.", "Requires account.") });
    throw kino.error("unavailable", String(c), { userMessage: "Bilibili: " + String(data.message || c) });
  }
  return data.data;
}

async function intlSearch(q, cursor) {
  const pn = cursor ? Math.max(1, parseInt(cursor, 10) || 1) : 1;
  const data = await intlJson(INTL_API + "/v2/search_v2?keyword=" + encodeURIComponent(q) + "&platform=tv&s_locale=en_US&pn=" + pn + "&ps=20");
  let out = []; const seen = new Set();
  for (const mod of (data.modules || [])) {
    for (const it of (mod.items || [])) {
      if (mod.type === "ogv" && it.season_id) {
        const id = "bts" + it.season_id; if (seen.has(id)) continue; seen.add(id);
        out.push({ id, ref: "s:" + it.season_id, title: cleanTitle(it.title), kind: "series", poster: posterUrl(it.cover), _priority: 1 });
      } else if (mod.type === "ugc" && it.aid) {
        const id = "btv" + it.aid; if (seen.has(id)) continue; seen.add(id);
        out.push({ id, ref: "v:" + it.aid, title: cleanTitle(it.title), kind: "movie", poster: posterUrl(it.cover), _priority: 2 });
      }
    }
  }
  out.sort((a, b) => a._priority - b._priority);
  out = out.map(i => { delete i._priority; return i; });
  return (out.length && pn < 5) ? { items: out, next: String(pn + 1) } : out;
}

function parseAnimeHtml(html) {
  const out = []; const seen = new Set();
  const decoded = String(html).replace(/\\"/g, '"').replace(/&quot;/g, '"').replace(/&#34;/g, '"');
  const re = /"season_id"\s*:\s*"?(\d{1,12})"?/g; let m;
  while ((m = re.exec(decoded)) !== null) {
    const id = m[1]; if (seen.has(id)) continue;
    const from = Math.max(0, m.index - 300); const win = decoded.slice(from, m.index + 300);
    let best = null, bestDist = 1e9;
    const reT = /"title"\s*:\s*"((?:[^"\\]|\\.){1,200})"/g; let tm;
    while ((tm = reT.exec(win)) !== null) {
      const dist = Math.abs(from + tm.index - m.index);
      if (dist < bestDist) { bestDist = dist; best = tm[1]; }
    }
    if (!best) continue;
    const title = cleanTitle(decodeJsonText(best)); if (!title) continue;
    let poster, bestP = 1e9;
    const reP = /((?:https?:)?\/\/)?(pic\.bstarstatic\.com\/[^"\\ ]{10,400})/g; let pm2;
    while ((pm2 = reP.exec(win)) !== null) {
      const dist = Math.abs(from + pm2.index - m.index);
      if (dist < bestP) { bestP = dist; poster = posterUrl(pm2[1] ? pm2[1] + pm2[2] : "https://" + pm2[2]); }
    }
    seen.add(id);
    out.push({ id: "bts" + id, ref: "s:" + id, title, kind: "series", poster });
    if (out.length >= 80) break;
  }
  return out;
}

function itemsViaSelect(html) {
  const out = [], seen = new Set();
  let matches;
  try { matches = kino.html.select(html, "a[href*='/play/']"); } catch { return out; }
  if (!matches || !matches.length) return out;
  for (const el of matches) {
    const href = (el.attrs && el.attrs.href) || "";
    const pm = href.match(/\/(?:[a-z]{2}\/)?play\/(\d{1,12})(?:\/\d{1,12})?/);
    if (!pm) continue;
    const id = pm[1]; if (seen.has(id)) continue;
    let title = cleanTitle((el.attrs && el.attrs.title) || "");
    if (!title) {
      const alt = (el.html || "").match(/alt="([^"]{1,200})"/);
      title = cleanTitle(alt ? alt[1] : el.text);
    }
    if (!title || title.length < 2) continue;
    const cm = (el.html || "").match(/((?:https?:)?\/\/)?(pic\.bstarstatic\.com\/[^"\\ )]{10,400})/);
    const poster = cm ? posterUrl(cm[1] ? cm[1] + cm[2] : "https://" + cm[2]) : undefined;
    seen.add(id);
    out.push({ id: "bts" + id, ref: "s:" + id, title, kind: "series", poster });
    if (out.length >= 80) break;
  }
  return out;
}

function itemsFromRenderedHtml(html) {
  const byRef = new Map();
  for (const it of itemsViaSelect(html)) if (it.ref && !byRef.has(it.ref)) byRef.set(it.ref, it);
  for (const it of parseAnimeHtml(html)) if (it.ref && !byRef.has(it.ref)) byRef.set(it.ref, it);
  return Array.from(byRef.values());
}

async function fetchPageViaBrowser(url, timeoutMs) {
  let page = null;
  try { page = await kino.browser.page(url, { waitFor: "/play/", timeoutMs: timeoutMs || 12000 }); } catch (e) {}
  if (!page || !page.html) return [];
  return itemsFromRenderedHtml(page.html);
}

async function fetchAnimePageItems() {
  try {
    const r = await kino.fetch(INTL_WEB + "/en/anime", { headers: intlHeaders({ Referer: INTL_WEB + "/en/", "User-Agent": UA }), timeoutMs: 12000 });
    if (!r.ok) return [];
    return parseAnimeHtml(r.text());
  } catch (e) { return []; }
}

async function catalogSection(url, cacheKey, allowBrowser) {
  const cached = readCache(cacheKey);
  if (cached?.length) return { items: cached, loaded: false };
  if (!allowBrowser || failRecent(failKeyOf(url))) return { items: [], loaded: false };
  let items = await fetchPageViaBrowser(url, url.indexOf("/popular") >= 0 ? 9000 : 12000);
  if (!items.length && url.indexOf("/anime") >= 0) items = await fetchAnimePageItems();
  if (items.length >= 4) { writeCache(cacheKey, items); return { items, loaded: true }; }
  setFailMarker(failKeyOf(url));
  return { items, loaded: true };
}

const HOME_KEYWORDS = [
  "LINK CLICK", "Healer Girl", "Love All Play", "RPG Real Estate", "Estab-Life", "Girls Band Cry", "BanG Dream", "Battle Through the Heavens", "Soul Land", "Throne of Seal", "The King's Avatar", "Heaven Official Blessing", "To Your Eternity", "The Faraway Paladin", "Shangri-La Frontier", "Summer Time Rendering", "Scissor Seven", "White Cat Legend",
  "Qi Refining for 3000 Years", "Carp Reborn", "A World Worth Protecting", "Rakshasa Street", "Spirits In Chinese Brushes", "The Invincible", "God Troubles Me", "Cinderella Chef", "The Eternal Strife", "The Story of Fengzhi Senla", "Master of the Star Spring",
];

async function destacadasAll(cuantas) {
  const out = [], seen = new Set();
  const kws = (cuantas ? HOME_KEYWORDS.slice(0, cuantas) : HOME_KEYWORDS);
  const responses = await Promise.all(kws.map(kw => intlSearch(kw, null).catch(() => null)));
  for (const res of responses) {
    if (!res) continue;
    const items = Array.isArray(res) ? res : res.items || [];
    let added = 0;
    for (const it of items) {
      if (added >= 4) break;
      if (it && it.kind === "series" && it.ref && !seen.has(it.ref)) { seen.add(it.ref); out.push(it); added++; }
    }
  }
  return out;
}

async function destacadasCached(allowNet, cuantasKw) {
  const cached = readCache("cache:destacadas2");
  if (cached?.length) return cached;
  if (!allowNet) return [];
  const items = await destacadasAll(cuantasKw);
  if (items.length) writeCache("cache:destacadas2", items, 120);
  return items;
}

async function enrichItems(items, max) {
  const out = items.slice(), targets = [];
  for (const it of out) {
    if (targets.length >= (max || 30)) break;
    if (it && it.ref && it.ref.startsWith("s:") && !(it.genres && it.genres.length)) targets.push(it);
  }
  if (!targets.length) return out;
  await Promise.all(targets.map(async (it) => {
    try {
      const info = await intlJson(INTL_API + "/v2/ogv/play/season_info?season_id=" + encodeURIComponent(it.ref.slice(2)) + "&platform=web");
      const season = (info && info.season) || {};
      const genres = (Array.isArray(season.styles) ? season.styles : []).slice(0, 5).map((g) => cleanTitle(g && g.title).slice(0, 30)).filter(Boolean);
      if (genres.length) { it.genres = genres; if (!it.badges || !it.badges.length) it.badges = genres.slice(0, 3); }
      const desc = cleanTitle(season.description || "").slice(0, 300);
      if (desc && !it.overview) it.overview = desc;
    } catch {}
  }));
  return out;
}

function mergeItems() {
  const byRef = new Map();
  for (const group of arguments) {
    for (const it of group || []) if (it && it.ref && !byRef.has(it.ref)) byRef.set(it.ref, it);
  }
  return Array.from(byRef.values());
}

const GENRE_ES = { Action: "Acción", Adventure: "Aventura", Comedy: "Comedia", Romance: "Romance", Fantasy: "Fantasía", Mystery: "Misterio", Suspense: "Suspense", Drama: "Drama", "Sci-Fi": "Ciencia ficción", "Slice of Life": "Vida cotidiana", Sports: "Deportes", School: "Escolar", Historical: "Histórico", "Martial Arts": "Artes marciales", Horror: "Terror", Isekai: "Isekai", Harem: "Harem", "Chinese Style": "Estilo chino", "Hot-blooded": "De sangre caliente", "Boys Love": "Boys love", "Girls Love": "Girls love" };
const GENRE_SKIP = { Anime: 1, Movies: 1, TV: 1, Film: 1, "TV Shows": 1 };
function genreLabelES(g) { return GENRE_ES[g] || g; }
function genreSections(pool) {
  const byGenre = new Map();
  for (const it of pool || []) {
    for (const g of (it && it.genres) || []) {
      const key = String(g || "").slice(0, 30);
      if (!key || GENRE_SKIP[key]) continue;
      if (!byGenre.has(key)) byGenre.set(key, []);
      byGenre.get(key).push(it);
    }
  }
  return Array.from(byGenre.keys()).map(g => ({ genre: g, items: byGenre.get(g) }))
    .filter(s => s.items.length >= 4).sort((a, b) => b.items.length - a.items.length);
}

async function intlHome() {
  const rows = [], t0 = Date.now();
  const anime = await catalogSection(INTL_WEB + "/en/anime", "cache:anime", true);
  if (anime.items.length >= 4) rows.push({ id: "bts-anime", title: t("Anime", "Anime"), items: anime.items.slice(0, 20), ref: "browse:anime", genre: "anime" });
  
  let popAllow = !anime.loaded;
  if (anime.loaded && !anime.items.length && Date.now() - t0 < 16000) popAllow = true;
  const popular = await catalogSection(INTL_WEB + "/en/popular", "cache:popular", popAllow);
  if (popular.items.length >= 4) rows.push({ id: "bts-popular", title: t("Tendencias", "Trending"), items: popular.items.slice(0, 20), ref: "browse:popular" });
  
  const dest = await destacadasCached(true);
  const pool = mergeItems(anime.items, popular.items, dest);
  for (const g of genreSections(pool).slice(0, 4)) {
    rows.push({ id: "bts-genre-" + g.genre.replace(/[^a-z0-9]+/gi, "-").slice(0, 20), title: genreLabelES(g.genre), items: g.items.slice(0, 20), ref: "browse:g:" + encodeURIComponent(g.genre) });
  }
  if (dest.length) rows.push({ id: "bts-destacadas", title: t("Destacadas", "Featured"), items: dest.slice(0, 20), ref: "browse:catalog" });

  const intlKeywords = [
    { id: "doramas", title: t("📺 Doramas", "📺 Doramas"), keyword: "dorama" },
    { id: "donghua", title: t("🐉 Donghua", "🐉 Donghua"), keyword: "donghua" },
    { id: "amv", title: t("🎵 AMV", "🎵 AMV"), keyword: "amv" }
  ];
  const kwPromises = intlKeywords.map(async (k) => {
    try {
      const res = await intlSearch(k.keyword, null);
      const items = Array.isArray(res) ? res : res.items || [];
      if (items.length > 0) return { id: k.id, title: k.title, items: items.slice(0, 20), ref: "browse:keyword:" + encodeURIComponent(k.keyword) };
    } catch (e) {}
    return null;
  });
  const kwRows = await Promise.all(kwPromises);
  rows.push(...kwRows.filter(r => r !== null));

  if (rows.length) return rows;
  throw kino.error("unavailable", "empty", { userMessage: t("Sin catálogo.", "No catalog.") });
}

function qLabel(q) {
  const map = { 120: "4K", 116: "1080P HDR", 112: "1080P+", 80: "1080p", 74: "720P60", 64: "720p", 32: "480p", 16: "360p", 15: "240p", 6: "240p" };
  return map[q] || String(q || "") + "p";
}

async function intlSubtitles(epId) {
  const data = await intlJson(INTL_API + "/v2/subtitle?platform=web&s_locale=en_US&episode_id=" + encodeURIComponent(epId));
  const list = data && (data.subtitles || data.video_subtitle || data.subtitle) || [];
  return list.filter(sub => sub.url && /\.srt(\?|$)/i.test(sub.url)).map(sub => ({ lang: cleanTitle(sub.lang_key || "en").slice(0, 20) || "en", url: sub.url, format: "srt" }));
}

async function intlResolve(kind, id) {
  const param = kind === "e" ? "ep_id" : "aid";
  const data = await intlJson(INTL_API + "/playurl?s_locale=en_US&platform=web&" + param + "=" + encodeURIComponent(id));
  const p = data && data.playurl;
  if (!p) throw kino.error("not_found", "no playurl", { userMessage: t("No encontrado.", "Not found.") });
  const vids = (p.video || []).map(x => x.video_resource || x).filter(v => v.url).sort((a, b) => b.quality - a.quality);
  const auds = (p.audio_resource || []).filter(a => a.url).sort((a, b) => b.bandwidth - a.bandwidth);
  if (!vids.length) throw kino.error("unavailable", "no urls", { userMessage: t("Sin enlaces.", "No links.") });
  const headers = { "User-Agent": INTL_UA, Referer: INTL_WEB + "/" };
  const stream = { url: vids[0].url, mime: "video/mp4", headers, label: qLabel(vids[0].quality) };
  if (p.duration) stream.durationMs = p.duration;
  if (auds.length) stream.audioTracks = [{ lang: "zh", url: auds[0].url, label: "Original" }];
  if (vids.length > 1) stream.alternatives = vids.slice(1, 8).map(v => ({ url: v.url, mime: "video/mp4", headers, label: qLabel(v.quality) }));
  if (kind === "e") { try { const subs = await intlSubtitles(id); if (subs.length) stream.subtitles = subs; } catch (e) {} }
  return stream;
}

// ---------------------------------------------------------------------------
// Funciones de Kino v26
// ---------------------------------------------------------------------------
export async function segments(query) {
  // Contrato real de Kino (apiVersion 7): segments(query) con kind/ids, nunca nuestro ref.
  const ref = refDeSesion();
  if (!ref || esRefInternacional(ref)) return { intro: null, outro: null };
  try {
    const data = await getJson(API + "/x/player/v2?bvid=" + encodeURIComponent(ref));
    const points = data.data?.view_points || [];
    const intro = points.find(p => p.type === 1);
    const outro = points.find(p => p.type === 2);
    return { intro: intro ? [intro.from, intro.to] : null, outro: outro ? [outro.from, outro.to] : null };
  } catch (e) { return { intro: null, outro: null }; }
}

export async function playlists() {
  return [
    { id: "trending", name: t("Tendencias", "Trending"), ref: "browse:popular" },
    { id: "anime", name: t("Anime", "Anime"), ref: "browse:anime" },
  ];
}

export async function download(ref) {
  const stream = await resolve(ref);
  return { url: stream.url, filename: `bilibili_${String(ref).replace(/:/g, "_")}.mp4`, headers: stream.headers };
}

export async function subtitles(arg) {
  // Contrato real de Kino: subtitles(arg) con kind/title/languages; los subtítulos
  // de China ya viajan dentro del stream (VTT propio), así que aquí no hay nada extra.
  return [];
}

export async function categories() {
  return [
    { id: "anime", name: t("Anime", "Anime") },
    { id: "movies", name: t("Películas", "Movies") },
    { id: "series", name: t("Series", "Series") },
  ];
}

// ---------------------------------------------------------------------------
// Pantalla propia (capability "screen", apiVersion 14)
// ---------------------------------------------------------------------------
function aKinoItem(it) {
  if (!it || !it.ref || !it.title) return null;
  const idLimpio = String(it.id != null ? it.id : it.ref).replace(/[^A-Za-z0-9._~-]/g, "_").replace(/^_+|_+$/g, "").slice(0, 120);
  if (!idLimpio) return null;
  const out = {
    id: idLimpio,
    ref: String(it.ref).slice(0, 4096),
    title: String(it.title).replace(/\s+/g, " ").trim().slice(0, 200),
    kind: it.kind === "series" ? "series" : "movie",
  };
  if (it.poster) out.poster = String(it.poster).slice(0, 2048);
  if (it.overview) out.overview = String(it.overview).replace(/\s+/g, " ").trim().slice(0, 120);
  return out;
}

function aListaKino(items, tope) {
  const out = [], vistos = new Set();
  for (const it of items || []) {
    const k = aKinoItem(it);
    if (k && !vistos.has(k.ref)) { vistos.add(k.ref); out.push(k); }
    if (out.length >= (tope || 18)) break;
  }
  return out;
}

async function cuentaInfo() {
  if (!sessdata()) return null;
  try {
    const data = await getJson(API + "/x/web-interface/nav");
    if (data.data && data.data.isLogin) {
      return {
        uname: cleanTitle(data.data.uname) || "?",
        mid: String(data.data.mid || ""),
        nivel: (data.data.level_info && data.data.level_info.current_level) || "?",
      };
    } else { DIAG.sesion = "no login"; }
  } catch (e) { DIAG.sesion = diagDe(e); }
  return null;
}

async function pantallaDatos() {
  const intl = mode() !== "china";
  for (const k of Object.keys(DIAG)) delete DIAG[k];
  const diag = [];
  const toma = async (nombre, fn) => {
    try {
      const r = await fn();
      if (Array.isArray(r)) {
        const sinSesion = (nombre === "historial" || nombre === "favoritos") && !sessdata();
        diag.push(nombre + ": " + (r.length ? String(r.length) + " items" : (sinSesion ? "0 (sin sesión)" : "0 (vacío)")));
      } else {
        diag.push(nombre + ": " + (r ? "ok" : "nulo"));
      }
      return r;
    } catch (e) {
      diag.push(nombre + ": ERROR " + diagDe(e));
      return [];
    }
  };
  const [hist, favs, recs, user, secciones] = await Promise.all([
    toma("historial", fetchHistory),
    toma("favoritos", fetchFavorites),
    toma(intl ? "tendencia" : "recomendados", async () => {
      if (intl) return destacadasCached(true, 12);
      if (sessdata()) {
        const feed = await fetchRecommended();
        if (feed.length) return feed;
        diag.push("recomendados: feed vacío, probando ranking público");
      } else {
        diag.push("recomendados: sin sesión, usando ranking público");
      }
      return rankingPopulares();
    }),
    cuentaInfo,
    intl ? Promise.resolve([]) : fetchSeccionesChina().catch(() => []),
  ]);
  diag.push("sesion: " + (sessdata() ? (user ? "ok" : "cookie sin validar") : "sin cookie"));
  if (BUSQUEDA_DIAG.ultima) diag.push("busqueda(última): ERROR " + BUSQUEDA_DIAG.ultima);
  else if (BUSQUEDA_DIAG.info) diag.push("busqueda(última): " + BUSQUEDA_DIAG.info);
  for (const k of Object.keys(DIAG)) diag.push(k + ": ERROR " + DIAG[k]);
  return {
    user: Array.isArray(user) ? null : user,
    historial: aListaKino(hist, 18),
    favoritos: aListaKino(favs, 18),
    recomendados: aListaKino(recs, 18),
    recsIntl: intl,
    recsRanking: !intl,
    secciones: (secciones || []).map((s) => ({ titulo: s.titulo, items: aListaKino(s.items, 12) })),
    diag,
    region: intl ? "intl" : "china",
    sesion: !!sessdata(),
  };
}

export function screen(ctx) {
  const s = (ctx && ctx.state) || {};
  const d = s.data;
  const tab = s.tab === "cuenta" ? "cuenta" : "inicio";
  const lang = (ctx && ctx.lang) === "en" ? "en" : "es";
  const L = (es, en) => (lang === "en" ? en : es);

  const cuerpo = [];
  if (!d) {
    cuerpo.push({ type: "Skeleton", shape: "block", lines: 2 });
    cuerpo.push({ type: "Skeleton", shape: "block", lines: 2 });
    cuerpo.push({ type: "Skeleton", shape: "block", lines: 2 });
  } else if (tab === "cuenta") {
    if (d.user) {
      cuerpo.push({ type: "Text", text: d.user.uname, style: "h4" });
      cuerpo.push({ type: "Text", text: L("UID " + d.user.mid + " · Nivel " + d.user.nivel, "UID " + d.user.mid + " · Level " + d.user.nivel), style: "caption" });
      cuerpo.push({ type: "TextButton", labelText: L("Actualizar", "Refresh"), icon: "refresh", onPressed: "cuenta" });
    } else {
      cuerpo.push({ type: "emptyState", title: L("Sin sesión", "No session"), text: L("Vincula tu cuenta en Ajustes ▸ Bilibili para ver tu historial y tus favoritos aquí.", "Link your account in Settings ▸ Bilibili to see your history and favorites here."), icon: "person" });
    }
    const diagLineas = [];
    diagLineas.push(L("Región: ", "Region: ") + (d.region || "?") + " · " + L("sesión: ", "session: ") + (d.sesion ? "sí" : "no"));
    for (const linea of (d.diag || [])) diagLineas.push(linea);
    for (const linea of diagLineas) {
      cuerpo.push({ type: "Text", text: linea.slice(0, 200), style: "caption" });
    }
  } else {
    let rails = 0;
    if (d.historial.length) { cuerpo.push({ type: "titleRail", title: L("Continuar viendo", "Continue watching"), items: d.historial, key: "rail-h" }); rails++; }
    if (d.favoritos.length) { cuerpo.push({ type: "titleRail", title: L("Favoritos", "Favorites"), items: d.favoritos, key: "rail-f" }); rails++; }
    if (d.recomendados.length) {
      const titulo = d.recsIntl ? L("Anime en tendencia", "Trending anime") : (d.recsRanking ? L("🔥 Populares", "🔥 Popular") : L("Recomendados", "Recommended"));
      cuerpo.push({ type: "titleRail", title: titulo, items: d.recomendados, key: "rail-r" });
      rails++;
    }
    (d.secciones || []).forEach((s, idx) => {
      if (!s.items || !s.items.length) return;
      cuerpo.push({ type: "titleRail", title: s.titulo, items: s.items, key: "rail-s" + idx });
      rails++;
    });
    if (!rails) {
      cuerpo.push({ type: "emptyState", title: L("Nada por aquí todavía", "Nothing here yet"), text: L("Vincula tu cuenta en Ajustes o mira algo primero.", "Link your account in Settings or watch something first."), icon: "info" });
    }
    cuerpo.push({ type: "TextButton", labelText: L("Recargar", "Reload"), icon: "refresh", onPressed: "recargar" });
  }

  return {
    type: "Scaffold",
    appBar: {
      type: "AppBar",
      title: "Bilibili",
      mergeWithKinoBar: true,
      dense: true,
      leading: { type: "IconButton", icon: "close", onPressed: { close: true } },
    },
    body: { type: "SingleChildScrollView", children: [ { type: "Column", gap: 12, padding: { bottom: 16 }, children: cuerpo } ] },
    bottomNavigationBar: {
      type: "NavigationBar",
      items: [
        { key: "inicio", icon: "home", label: L("Inicio", "Home") },
        { key: "cuenta", icon: "person", label: L("Cuenta", "Account") },
      ],
      value: tab,
      onChanged: "tab",
    },
  };
}

export async function screenEvent(ev) {
  const e = ev || {};
  if (e.name === "tab") {
    return { state: { tab: e.value === "cuenta" ? "cuenta" : "inicio" } };
  }
  if (e.name === "open" || e.name === "recargar" || e.name === "cuenta") {
    try {
      const data = await pantallaDatos();
      return { state: { data } };
    } catch (err) {
      return {
        state: { data: { user: null, historial: [], favoritos: [], recomendados: [], recsIntl: mode() !== "china" } },
        toast: { text: t("No se pudo cargar.", "Could not load."), role: "error" },
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Widget de inicio (homeWidget, enhancements["35"], Kino 0.9.94+)
// ---------------------------------------------------------------------------
export async function widget() {
  try {
    let items = [];
    let titulo = "";
    if (sessdata()) {
      try { items = await fetchHistory(); } catch (e) { items = []; }
      if (items.length) titulo = t("Continuar viendo", "Continue watching");
    }
    if (!items.length) {
      try { items = await destacadasCached(true); } catch (e) { items = []; }
      if (items.length) titulo = t("Anime en tendencia", "Trending anime");
    }
    if (!items.length) return null;
    const out = [];
    for (const it of items) {
      if (!it || !it.ref || !it.title || it.adult) continue;
      const entry = {
        title: String(it.title).replace(/\s+/g, " ").slice(0, 60),
        ref: String(it.ref).slice(0, 4096),
        kind: it.kind === "series" ? "series" : "movie",
      };
      const sub = it.overview ? String(it.overview).replace(/\s+/g, " ").trim().slice(0, 60) : "";
      if (sub) entry.subtitle = sub;
      if (it.poster) entry.image = String(it.poster).slice(0, 2048);
      out.push(entry);
      if (out.length >= 6) break;
    }
    if (!out.length) return null;
    return { title: titulo.slice(0, 40) || "Bilibili", items: out };
  } catch (e) { return null; }
}

// ---------------------------------------------------------------------------
// Exportaciones Base
// ---------------------------------------------------------------------------
export async function search(query) {
  const q = (query.q || "").trim();
  if (!q) return [];
  if (mode() === "china") return cnSearch(q);
  return intlSearch(q, query.cursor);
}

export async function home() {
  if (mode() === "china") return cnHome();
  return intlHome();
}

export async function browse(ref, cursor) {
  const r = String(ref);
  const page = cursor ? parseInt(cursor) : 1;

  if (mode() === "china") {
    if (r.startsWith("browse:rid:")) {
      const rid = r.split(":")[2];
      const res = await getJson(API + "/x/web-interface/ranking/v2?rid=" + rid + "&type=all");
      return { items: (res.data?.list || []).map(toVideoItem), next: null };
    }
    if (r.startsWith("browse:keyword:")) {
      const keyword = decodeURIComponent(r.slice(15));
      const res = await getJson(API + "/x/web-interface/search/type?search_type=video&keyword=" + encodeURIComponent(keyword) + "&page=" + page);
      const list = res.data?.result || [];
      const next = (res.data?.numPages && page < res.data?.numPages) ? String(page + 1) : null;
      return { items: list.map(toVideoItem), next };
    }
  } else {
    if (r.startsWith("browse:keyword:")) {
      const keyword = decodeURIComponent(r.slice(15));
      const res = await intlSearch(keyword, cursor || "1");
      return { items: Array.isArray(res) ? res : res.items || [], next: res.next || null };
    }
  }

  if (cursor) return { items: [], next: null };
  
  if (r === "browse:anime") {
    const anime = await catalogSection(INTL_WEB + "/en/anime", "cache:anime", true);
    let items = anime.items;
    if (!items.length) items = await destacadasCached(true);
    const enriched = await enrichItems(items, 25);
    if (anime.items.length) writeCache("cache:anime", anime.items, 60);
    return { items: enriched.slice(0, 100), next: null };
  }
  
  if (r === "browse:popular") {
    const popular = await catalogSection(INTL_WEB + "/en/popular", "cache:popular", true);
    if (!popular.items.length) throw kino.error("unavailable", "empty", { userMessage: "Error." });
    const enrichedPop = await enrichItems(popular.items, 25);
    writeCache("cache:popular", popular.items, 60);
    return { items: enrichedPop.slice(0, 100), next: null };
  }
  
  if (r.startsWith("browse:g:")) {
    const genre = decodeURIComponent(r.slice(9));
    const pool = await destacadasCached(true);
    const sec = genreSections(pool).find(s => s.genre === genre);
    const items = sec ? sec.items : [];
    if (!items.length) throw kino.error("unavailable", "empty", { userMessage: "Error." });
    return { items: (await enrichItems(items, 25)).slice(0, 100), next: null };
  }
  
  if (r === "browse:catalog") {
    const anime = await catalogSection(INTL_WEB + "/en/anime", "cache:anime", false);
    const popular = await catalogSection(INTL_WEB + "/en/popular", "cache:popular", !anime.loaded);
    const dest = await destacadasCached(true);
    const all = mergeItems(anime.items, popular.items, dest);
    if (!all.length) throw kino.error("unavailable", "empty", { userMessage: "Error." });
    return { items: (await enrichItems(all, 25)).slice(0, 100), next: null };
  }
  return { items: [], next: null };
}

export async function episodes(ref) {
  const s = String(ref || "");
  if (!s.startsWith("s:")) return { episodes: [] };
  const seasonId = s.slice(2);
  const info = await intlJson(INTL_API + "/v2/ogv/play/season_info?season_id=" + encodeURIComponent(seasonId) + "&platform=web");
  const season = (info && info.season) || {};
  const epsData = await intlJson(INTL_API + "/v2/ogv/play/episodes?season_id=" + encodeURIComponent(seasonId) + "&platform=web");
  const episodes = [];
  let autoNum = 0;
  (epsData.sections || []).forEach((sec, si) => {
    (sec.episodes || []).forEach(ep => {
      if (!ep || !ep.episode_id) return;
      autoNum++;
      episodes.push({ season: si + 1, number: autoNum, ref: "e:" + ep.episode_id, title: cleanTitle(ep.long_title_display || ep.title_display) || t("Capítulo ", "Episode ") + autoNum, still: posterUrl(ep.cover) });
    });
  });
  if (!episodes.length) throw kino.error("not_found", "empty", { userMessage: "Error." });
  return { series: { title: cleanTitle(season.title), poster: posterUrl(season.cover), backdrop: posterUrl(season.horizontal_cover), overview: cleanTitle(season.description || "").slice(0, 2000), genres: (season.styles || []).slice(0, 5).map(g => cleanTitle(g && g.title)).filter(Boolean) }, episodes };
}

export async function resolve(ref) {
  const s = String(ref || "");
  let stream;
  if (s.startsWith("e:")) stream = await intlResolve("e", s.slice(2));
  else if (s.startsWith("v:")) stream = await intlResolve("v", s.slice(2));
  else stream = await cnResolve(s);
  rememberSesion(s);
  return stream;
}
