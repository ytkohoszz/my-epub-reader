import { App, DataAdapter, Modal, Notice, TFile, requestUrl } from "obsidian";
import type MyEpubPlugin from "./main";
import { globalObsidianApp, isRecord } from "./navigation";
import { getErrorMessage } from "./settings";

export const EXAMPLE_SEP = " — ";
const TRANSLATE_PER_POS = 4;
const TRANSLATE_TIMEOUT_MS = 10000;
const AI_TRANSLATE_TIMEOUT_MS = 20000;
const MAX_TRANSLATION_CACHE = 2000;
const TRANSLATION_CACHE_DEBOUNCE_MS = 2000;
const TRANSLATION_CACHE_FILENAME = "translations-cache.json";

export const normStr = (s: string) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
export const normText = (s: string) =>
  String(s ?? "").toLowerCase().replace(/[“”"']/g, "").replace(/\s+/g, " ").trim();

function lightStemToken(token: string): string {
  const w = token.trim();
  if (w.length < 4) return w;

  if (w.endsWith("ies") && w.length >= 5) {
    return w.slice(0, -3) + "y";
  }
  if (w.endsWith("ly") && w.length >= 5) {
    return w.slice(0, -2);
  }
  if (w.endsWith("ing") && w.length >= 6) {
    const stem = w.slice(0, -3);
    const last = stem.charAt(stem.length - 1);
    const prev = stem.charAt(stem.length - 2);
    if (stem.length >= 4 && last === prev && /[bdfgklmnprstvz]/.test(last)) {
      return stem.slice(0, -1);
    }
    return stem;
  }
  if (w.endsWith("ed") && w.length >= 5) {
    const stem = w.slice(0, -2);
    const last = stem.charAt(stem.length - 1);
    const prev = stem.charAt(stem.length - 2);
    if (stem.length >= 4 && last === prev && /[bdfgklmnprstvz]/.test(last)) {
      return stem.slice(0, -1);
    }
    return stem;
  }
  if (w.endsWith("es") && w.length >= 5) {
    if (/(ches|shes|xes|zes|sses)$/.test(w)) {
      return w.slice(0, -2);
    }
    return w.slice(0, -1);
  }
  if (w.endsWith("s") && !/(ss|us|is)$/.test(w)) {
    return w.slice(0, -1);
  }
  return w;
}

export const wordKey = (s: string): string => {
  const base = normText(s).replace(/^(to|a|an|the)\s+/, "");
  if (!base) return "";
  return base
    .split(" ")
    .filter(Boolean)
    .map(lightStemToken)
    .join(" ");
};

export const cleanExample = (s: string) =>
  String(s ?? "").replace(/\s+/g, " ").replace(/:{2,}/g, ":").replace(/==|\*\*/g, "").trim();

export const encodeInline = (s: string) =>
  String(s ?? "").replace(/\r?\n|\r/g, " ").replace(/\)/g, "⟩").replace(/\(/g, "⟨").trim();

const decodeInline = (s: string) =>
  String(s ?? "").replace(/⟩/g, ")").replace(/⟨/g, "(").trim();

// Удаляем опциональные [id]-ассерты из EPUB CFI, чтобы ссылка не ломала синтаксис [[...]]
export function sanitizeCfiForLink(cfi: string | null | undefined): string {
  if (!cfi) return "";
  const stripped = cfi.trim().replace(/\[(?:[^\]^]|\^.)*\]/g, "");
  if (!stripped.startsWith("epubcfi(") || /[\[\]|#]/.test(stripped)) return "";
  return stripped;
}

export function getTodayISO(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function speakEnglishText(text: string) {
  const clean = String(text ?? "").replace(/\[.*?\]/g, "").trim();
  if (!clean || typeof window === "undefined" || !("speechSynthesis" in window)) return;
  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(clean);
    utter.lang = "en-US";
    utter.rate = 0.94;
    const voices = window.speechSynthesis.getVoices?.() || [];
    const preferred =
      voices.find(
        (v) => /en[-_](US|GB)/i.test(v.lang) && /natural|google|samantha|daniel|alex/i.test(v.name)
      ) || voices.find((v) => /^en/i.test(v.lang));
    if (preferred) utter.voice = preferred;
    window.speechSynthesis.speak(utter);
  } catch {
    // Игнорируем ошибку TTS
  }
}

export function cleanSelectedWord(raw: string): string {
  return String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[\s.,!?;:()"“”«»„‟'‘’—–\-[\]{}<>/\\|]+|[\s.,!?;:()"“”«»„‟'‘’—–\-[\]{}<>/\\|]+$/g, "")
    .trim();
}

export function cleanSelectedQuote(raw: string): string {
  return String(raw ?? "").replace(/\s+/g, " ").trim();
}

export function extractLinkTarget(raw: unknown): string | null {
  if (!raw) return null;
  if (isRecord(raw) && typeof raw.path === "string") return raw.path.trim();
  const str = String(raw).trim();
  const clean = str.startsWith("[[") && str.endsWith("]]") ? str.slice(2, -2) : str;
  const barIdx = clean.indexOf("|");
  const hashIdx = clean.indexOf("#");
  let cutIdx = clean.length;
  if (barIdx !== -1 && barIdx < cutIdx) cutIdx = barIdx;
  if (hashIdx !== -1 && hashIdx < cutIdx) cutIdx = hashIdx;
  const target = clean.slice(0, cutIdx).trim();
  return target || null;
}

export interface BookNoteInfo {
  file: TFile;
  path: string;
  fileName: string;
  title: string;
  author: string;
  status: string;
  bookPropRaw: string;
  linkedEpubPath: string | null;
}

export function loadBookNotesFromVault(app: App, booksFolder: string): BookNoteInfo[] {
  const folderPrefix = booksFolder.replace(/\/+$/, "") + "/";
  const files = app.vault.getMarkdownFiles().filter((f) => f.path.startsWith(folderPrefix));
  const result: BookNoteInfo[] = [];

  for (const f of files) {
    const fm = app.metadataCache.getFileCache(f)?.frontmatter || {};
    const title = String(fm["название"] || f.basename).trim();
    const author = String(fm["автор"] || "").trim();
    const status = String(fm["статус"] || "В планах").trim();
    const rawBook = fm["книга"] !== undefined && fm["книга"] !== null ? String(fm["книга"]).trim() : "";

    let linkedEpubPath: string | null = null;
    const linkTarget = extractLinkTarget(rawBook);
    if (linkTarget) {
      const dest = app.metadataCache.getFirstLinkpathDest(linkTarget, f.path);
      linkedEpubPath = dest ? dest.path : linkTarget;
    }

    result.push({
      file: f,
      path: f.path,
      fileName: f.basename,
      title,
      author,
      status,
      bookPropRaw: rawBook,
      linkedEpubPath,
    });
  }

  return result;
}

export function findMatchingBookNotes(
  app: App,
  epubFile: TFile,
  booksFolder: string
): { exactByProp: BookNoteInfo[]; byTitle: BookNoteInfo[]; all: BookNoteInfo[] } {
  const all = loadBookNotesFromVault(app, booksFolder);

  const exactByProp = all.filter((b) => {
    if (!b.linkedEpubPath) return false;
    return (
      b.linkedEpubPath === epubFile.path ||
      normStr(b.linkedEpubPath) === normStr(epubFile.name) ||
      normStr(b.linkedEpubPath) === normStr(epubFile.basename)
    );
  });

  if (exactByProp.length > 0) {
    return { exactByProp, byTitle: [], all };
  }

  const epubNorm = normStr(epubFile.basename);
  const byTitle = all.filter((b) => {
    const tNorm = normStr(b.title);
    const fNorm = normStr(b.fileName);
    return (
      tNorm === epubNorm ||
      fNorm === epubNorm ||
      (tNorm.length >= 4 && epubNorm.includes(tNorm))
    );
  });

  return { exactByProp: [], byTitle, all };
}

export async function ensureFolderExists(app: App, folderPath: string) {
  const parts = folderPath.split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!(await app.vault.adapter.exists(current))) {
      await app.vault.createFolder(current);
    }
  }
}

export async function ensureQuotesFile(app: App, quotesFilePath: string): Promise<TFile> {
  const existing = app.vault.getAbstractFileByPath(quotesFilePath);
  if (existing instanceof TFile) return existing;

  const folder = quotesFilePath.includes("/")
    ? quotesFilePath.slice(0, quotesFilePath.lastIndexOf("/"))
    : "";
  if (folder) await ensureFolderExists(app, folder);

  const initialContent =
    "---\nтип: Цитатник\nнаправление: Досуг\n---\n\n# 📚 Цитаты, мысли и принципы\n\n";
  return await app.vault.create(quotesFilePath, initialContent);
}

export interface TranslationGroup {
  pos: string;
  terms: string[];
}

interface TranslationCacheRecord {
  groups: TranslationGroup[];
  updatedAt: number;
}

const translationCache = new Map<string, TranslationCacheRecord>();
let cacheAdapter: DataAdapter | null = null;
let cacheFilePath = "";
let cacheLoadedFromDisk = false;
let cacheLoadPromise: Promise<void> | null = null;
let cacheSaveTimer: number | null = null;

export function configureTranslationCache(app: App, pluginDir?: string) {
  cacheAdapter = app.vault.adapter;
  const dir =
    pluginDir ||
    `${app.vault.configDir}/plugins/my-epub-reader`;
  cacheFilePath = `${dir}/${TRANSLATION_CACHE_FILENAME}`;
}

function resolveCacheAdapterAndPath(): { adapter: DataAdapter; path: string } | null {
  if (cacheAdapter && cacheFilePath) {
    return { adapter: cacheAdapter, path: cacheFilePath };
  }
  const globalApp = typeof window !== "undefined" ? globalObsidianApp() : undefined;
  if (globalApp?.vault?.adapter) {
    configureTranslationCache(globalApp);
    if (cacheAdapter && cacheFilePath) {
      return { adapter: cacheAdapter, path: cacheFilePath };
    }
  }
  return null;
}

async function ensureTranslationCacheLoaded(): Promise<void> {
  if (cacheLoadedFromDisk) return;
  if (cacheLoadPromise) return cacheLoadPromise;

  cacheLoadPromise = (async () => {
    const resolved = resolveCacheAdapterAndPath();
    if (!resolved) {
      cacheLoadedFromDisk = true;
      return;
    }
    try {
      if (await resolved.adapter.exists(resolved.path)) {
        const raw = await resolved.adapter.read(resolved.path);
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          const entries = Object.entries(parsed as Record<string, TranslationCacheRecord>);
          entries.sort((a, b) => (a[1]?.updatedAt ?? 0) - (b[1]?.updatedAt ?? 0));
          for (const [k, v] of entries) {
            if (v && Array.isArray(v.groups) && v.groups.length > 0) {
              translationCache.set(k, {
                groups: v.groups,
                updatedAt: typeof v.updatedAt === "number" ? v.updatedAt : Date.now(),
              });
            }
          }
          pruneTranslationCacheInMemory();
        }
      }
    } catch {
      // Игнорируем
    } finally {
      cacheLoadedFromDisk = true;
      cacheLoadPromise = null;
    }
  })();

  return cacheLoadPromise;
}

function pruneTranslationCacheInMemory() {
  if (translationCache.size <= MAX_TRANSLATION_CACHE) return;
  const entries = Array.from(translationCache.entries());
  entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  const toRemoveCount = translationCache.size - MAX_TRANSLATION_CACHE;
  for (let i = 0; i < toRemoveCount; i++) {
    const item = entries[i];
    if (item) translationCache.delete(item[0]);
  }
}

async function writeTranslationCacheToDisk(): Promise<void> {
  const resolved = resolveCacheAdapterAndPath();
  if (!resolved) return;
  try {
    pruneTranslationCacheInMemory();
    const obj: Record<string, TranslationCacheRecord> = {};
    for (const [k, v] of translationCache.entries()) {
      obj[k] = v;
    }
    await resolved.adapter.write(resolved.path, JSON.stringify(obj));
  } catch {
    // Игнорируем
  }
}

function scheduleSaveTranslationCache() {
  if (cacheSaveTimer !== null) window.clearTimeout(cacheSaveTimer);
  cacheSaveTimer = window.setTimeout(() => {
    cacheSaveTimer = null;
    void writeTranslationCacheToDisk();
  }, TRANSLATION_CACHE_DEBOUNCE_MS);
}

export async function flushTranslationCache(): Promise<void> {
  if (cacheSaveTimer === null) return;
  window.clearTimeout(cacheSaveTimer);
  cacheSaveTimer = null;
  await writeTranslationCacheToDisk();
}

const DESKTOP_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7",
};

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(`нет ответа за ${ms / 1000} с`)), ms);
    p.then(
      value => { window.clearTimeout(timer); resolve(value); },
      (error: unknown) => { window.clearTimeout(timer); reject(error); }
    );
  });
}

function parseGoogleData(d: unknown): TranslationGroup[] {
  const groups: TranslationGroup[] = [];
  const list: unknown[] = Array.isArray(d) ? d : [];
  const record = isRecord(d) ? d : {};
  const termsFrom = (value: unknown): string[] =>
    (Array.isArray(value) ? value as unknown[] : [])
      .filter((term): term is string => typeof term === "string" && Boolean(term.trim()))
      .map(term => term.trim()).slice(0, TRANSLATE_PER_POS);
  if (Array.isArray(list[1])) {
    (list[1] as unknown[]).forEach(entry => {
      if (!Array.isArray(entry)) return;
      const e: unknown[] = entry;
      const terms = termsFrom(e[1]);
      if (terms.length) {
        groups.push({
          pos: String(e[0] || "перевод"),
          terms,
        });
      }
    });
  }
  if (!groups.length && Array.isArray(record.dict)) {
    (record.dict as unknown[]).forEach(entry => {
      if (!isRecord(entry)) return;
      const terms = termsFrom(entry.terms);
      if (terms.length) {
        groups.push({
          pos: String(entry.pos || "перевод"),
          terms,
        });
      }
    });
  }
  if (!groups.length && Array.isArray(record.sentences)) {
    const main = (record.sentences as unknown[]).map(s => isRecord(s) && typeof s.trans === "string" ? s.trans : "").join("").trim();
    if (main) groups.push({ pos: "перевод", terms: [main] });
  }
  if (!groups.length && Array.isArray(list[0])) {
    const main = (list[0] as unknown[]).map(s => Array.isArray(s) && typeof s[0] === "string" ? s[0] : "").join("").trim();
    if (main) groups.push({ pos: "перевод", terms: [main] });
  }
  if (!groups.length && typeof list[0] === "string" && list[0].trim()) {
    groups.push({ pos: "перевод", terms: [list[0].trim()] });
  }
  return groups;
}

export async function fetchTranslations(word: string): Promise<TranslationGroup[]> {
  const cleanWord = String(word ?? "").trim();
  if (!cleanWord) throw new Error("пустой запрос");

  await ensureTranslationCacheLoaded();

  const cacheKey = cleanWord.toLowerCase();
  const cached = translationCache.get(cacheKey);
  if (cached && cached.groups.length > 0) {
    cached.updatedAt = Date.now();
    scheduleSaveTranslationCache();
    return cached.groups;
  }

  const q = encodeURIComponent(cleanWord);
  const endpoints = [
    `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=en&tl=ru&q=${q}`,
    `https://translate.googleapis.com/translate_a/single?client=gtx&dt=t&dt=bd&dj=1&sl=en&tl=ru&q=${q}`,
    `https://translate.google.com/translate_a/single?client=at&sl=en&tl=ru&dt=t&dt=bd&q=${q}`,
    `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=ru&dt=t&dt=bd&q=${q}`,
  ];

  let lastErr: unknown = null;
  for (const url of endpoints) {
    try {
      const r = await withTimeout(requestUrl({ url, headers: DESKTOP_HEADERS }), TRANSLATE_TIMEOUT_MS);
      const data = typeof r.json === "object" && r.json !== null ? r.json : JSON.parse(r.text);
      const groups = parseGoogleData(data);
      if (groups.length) {
        translationCache.set(cacheKey, { groups, updatedAt: Date.now() });
        pruneTranslationCacheInMemory();
        scheduleSaveTranslationCache();
        return groups;
      }
    } catch (e) {
      lastErr = e;
    }
  }

  try {
    const fallbackUrl = `https://api.mymemory.translated.net/get?q=${q}&langpair=en%7Cru`;
    const r = await withTimeout(
      requestUrl({ url: fallbackUrl, headers: DESKTOP_HEADERS }),
      TRANSLATE_TIMEOUT_MS
    );
    const raw: unknown = typeof r.json === "object" && r.json !== null ? r.json : JSON.parse(r.text);
    const data = isRecord(raw) ? raw : {};
    const termsSet = new Set<string>();

    const mainText = isRecord(data.responseData) ? data.responseData.translatedText : null;
    if (typeof mainText === "string" && mainText.trim() && mainText.toLowerCase() !== cacheKey) {
      termsSet.add(mainText.trim().toLowerCase());
    }
    if (Array.isArray(data?.matches)) {
      (data.matches as unknown[]).forEach(m => {
        const t = isRecord(m) && typeof m.translation === "string" ? m.translation.trim() : "";
        if (t && t.toLowerCase() !== cacheKey && !/[a-zA-Z]{3,}/.test(t)) {
          termsSet.add(t.toLowerCase());
        }
      });
    }

    const terms = [...termsSet].slice(0, TRANSLATE_PER_POS);
    if (terms.length) {
      const groups = [{ pos: "перевод", terms }];
      translationCache.set(cacheKey, { groups, updatedAt: Date.now() });
      pruneTranslationCacheInMemory();
      scheduleSaveTranslationCache();
      return groups;
    }
  } catch (e) {
    lastErr = e;
  }

  throw lastErr || new Error("сервисы перевода временно недоступны");
}

export interface QuickTranslateContext {
  bookTitle?: string;
  bookAuthor?: string;
  surroundingContext?: string;
}

export interface QuickTranslateOptions {
  provider?: "ai" | "google";
  apiUrl?: string;
  apiKey?: string;
  model?: string;
  context?: QuickTranslateContext;
  forceRefresh?: boolean;
}

export interface QuickTranslationResult {
  text: string;
  groups: TranslationGroup[];
  provider: "ai" | "google";
  fallbackNote?: string;
}

function hashShortContext(str: string): string {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function formatGroupsAsPlainText(groups: TranslationGroup[]): string {
  if (!groups.length) return "";
  const first = groups[0];
  if (groups.length === 1 && first) {
    return first.terms.join("; ");
  }
  return groups.map((g) => `${g.pos}: ${g.terms.join(", ")}`).join("\n");
}

async function fetchAiTranslation(
  cleanText: string,
  opts: QuickTranslateOptions
): Promise<string> {
  const apiKey = (opts.apiKey || "").trim();
  const apiUrl = (opts.apiUrl || "https://openrouter.ai/api/v1/chat/completions").trim();
  const model = (opts.model || "google/gemini-2.5-flash").trim();
  if (!apiKey) throw new Error("не указан API-ключ");

  const isShortPhrase = cleanText.split(/\s+/).filter(Boolean).length <= 3 && !/[.!?]/.test(cleanText);
  const ctx = opts.context;
  const metaParts: string[] = [];
  if (ctx?.bookTitle) {
    metaParts.push(`Книга: «${ctx.bookTitle}»${ctx.bookAuthor ? ` (${ctx.bookAuthor})` : ""}.`);
  }
  if (ctx?.surroundingContext) {
    metaParts.push(
      `Окружающий абзац (только для понимания контекста, НЕ переводи его целиком): """${ctx.surroundingContext}"""`
    );
  }

  const systemPrompt = isShortPhrase
    ? [
        "Ты профессиональный литературный переводчик с английского на современный естественный русский.",
        "Переведи точный смысл слова или короткого выражения с учётом контекста книги.",
        "Выдай ТОЛЬКО перевод (1–3 самых точных значения через «; », первым — значение в данном контексте). Без вводных слов, пояснений и кавычек.",
      ].join(" ")
    : [
        "Ты профессиональный литературный переводчик с английского на современный естественный русский.",
        "Переведи фрагмент живо, точно по смыслу, стилю и идиомам, без кальки и канцелярита.",
        "Выдай ТОЛЬКО готовый русский перевод выделенного фрагмента, без комментариев, примечаний и лишних кавычек.",
      ].join(" ");

  const userPrompt = metaParts.length
    ? `${metaParts.join("\n")}\n\nПереведи только этот фрагмент:\n${cleanText}`
    : cleanText;

  const r = await withTimeout(
    requestUrl({
      url: apiUrl,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        "X-Title": "Obsidian EPUB Reader",
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
      throw: false,
    }),
    AI_TRANSLATE_TIMEOUT_MS
  );

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(r.text);
  } catch {
    parsed = null;
  }

  if (r.status >= 400) {
    let errDetail = `HTTP ${r.status}`;
    if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === "string") {
      errDetail = parsed.error.message;
    }
    throw new Error(errDetail);
  }

  if (!isRecord(parsed) || !Array.isArray(parsed.choices)) {
    throw new Error("пустой ответ от ИИ");
  }
  const firstChoice = parsed.choices[0];
  const msg = isRecord(firstChoice) && isRecord(firstChoice.message) ? firstChoice.message : null;
  const content = msg && typeof msg.content === "string" ? msg.content.trim() : "";
  if (!content) throw new Error("пустой перевод от ИИ");

  const hadOuterQuotes = /^[«"“].*[»"”]$/.test(cleanText);
  return hadOuterQuotes ? content : content.replace(/^[«"“]([\s\S]*)[»"”]$/, "$1").trim();
}

export async function fetchQuickTranslation(
  rawText: string,
  opts?: QuickTranslateOptions
): Promise<QuickTranslationResult> {
  const cleanText = String(rawText ?? "").trim();
  if (!cleanText) throw new Error("пустой запрос");

  await ensureTranslationCacheLoaded();

  const wantsAi = (opts?.provider ?? "ai") === "ai";
  const hasKey = Boolean(opts?.apiKey?.trim());
  const model = (opts?.model || "google/gemini-2.5-flash").trim().toLowerCase();

  let fallbackNote: string | undefined;

  if (wantsAi && hasKey) {
    const wordCount = cleanText.split(/\s+/).filter(Boolean).length;
    const ctxTag =
      wordCount <= 4 && opts?.context?.surroundingContext
        ? `::ctx:${hashShortContext(opts.context.surroundingContext)}`
        : "";
    const aiCacheKey = `ai::${model}${ctxTag}::${cleanText.toLowerCase()}`;

    if (!opts?.forceRefresh) {
      const cached = translationCache.get(aiCacheKey);
      const cachedText = cached?.groups?.[0]?.terms?.[0];
      if (cached && cachedText) {
        cached.updatedAt = Date.now();
        scheduleSaveTranslationCache();
        return {
          text: cachedText,
          groups: cached.groups,
          provider: "ai",
        };
      }
    }

    try {
      const translated = await fetchAiTranslation(cleanText, opts ?? {});
      const groups: TranslationGroup[] = [{ pos: "перевод", terms: [translated] }];
      translationCache.set(aiCacheKey, { groups, updatedAt: Date.now() });
      pruneTranslationCacheInMemory();
      scheduleSaveTranslationCache();
      return { text: translated, groups, provider: "ai" };
    } catch (e: unknown) {
      fallbackNote = `ИИ недоступен (${getErrorMessage(e)}), показан Google`;
    }
  } else if (wantsAi && !hasKey) {
    fallbackNote = "Google (добавь API-ключ в настройках плагина для ИИ-перевода)";
  }

  const groups = await fetchTranslations(cleanText);
  return {
    text: formatGroupsAsPlainText(groups),
    groups,
    provider: "google",
    fallbackNote,
  };
}

interface ExistingWordCard {
  lineNumber: number;
  front: string;
  word: string;
  back: string;
  key: string;
}

function parseExistingWordsForDuplicates(content: string): ExistingWordCard[] {
  const lines = String(content ?? "").split(/\r?\n/);
  const result: ExistingWordCard[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const srIdx = line.indexOf("<!--SR:");
    const cardPart = srIdx === -1 ? line : line.slice(0, srIdx);
    if (!/:{2,3}/.test(cardPart) || cardPart.trimStart().startsWith("#")) continue;

    const parts = cardPart.split(/:{2,3}/);
    const rawFront = (parts[0] ?? "").replace(/^[-*+]\s+/, "").trim();
    const rawBackJoined = parts.slice(1).join(" ").trim();

    const exIdx = rawFront.indexOf(EXAMPLE_SEP);
    const word = exIdx === -1 ? rawFront : rawFront.slice(0, exIdx).trim();

    let cleanBack = rawBackJoined;
    const inlineMatch = rawBackJoined.match(
      /^(.*?)\s*\((?:источник|книга)::\s*(\[\[[^\]]+\]\])\)\s*(?![\s\S])/i
    );
    if (inlineMatch?.[1] !== undefined) {
      cleanBack = inlineMatch[1].trim();
    } else {
      const dotMatch = rawBackJoined.match(/^(.*?)\s*(?:·|\|)\s*(\[\[[^\]]+\]\])\s*(?![\s\S])/);
      if (dotMatch?.[1] !== undefined) {
        cleanBack = dotMatch[1].trim();
      }
    }

    result.push({
      lineNumber: i + 1,
      front: rawFront,
      word,
      back: cleanBack,
      key: wordKey(word),
    });
  }

  return result;
}

interface ExistingQuoteRecord {
  lineNumber: number;
  text: string;
  normKey: string;
  bookTarget: string | null;
  bookTitleNorm: string;
}

function parseExistingQuotesForDuplicates(content: string): ExistingQuoteRecord[] {
  const lines = String(content ?? "").split(/\r?\n/);
  const result: ExistingQuoteRecord[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? "").trim();
    if (!line.startsWith("-") || !line.includes("цитата::")) continue;

    const fields: Record<string, string> = {};
    const fieldRegex = /\(([а-яА-Яa-zA-Z0-9_]+)::\s*([^)]+)\)/g;
    for (const m of line.matchAll(fieldRegex)) {
      const k = m[1]?.trim();
      const v = m[2]?.trim();
      if (k && v) fields[k] = v;
    }

    const rawText = fields["цитата"] ? decodeInline(fields["цитата"]) : "";
    if (!rawText) continue;

    const linkTarget =
      extractLinkTarget(fields["книга_ссылка"]) || extractLinkTarget(fields["книга"]);
    const bookTitleNorm = normStr(decodeInline(fields["книга"] || ""));

    result.push({
      lineNumber: i + 1,
      text: rawText,
      normKey: normText(rawText),
      bookTarget: linkTarget,
      bookTitleNorm,
    });
  }

  return result;
}

function isQuoteInSelectedBook(q: ExistingQuoteRecord, book: BookNoteInfo | null): boolean {
  if (!book) return false;
  if (q.bookTarget) {
    const cleanTarget = normStr(q.bookTarget.replace(/\.md$/i, ""));
    if (
      cleanTarget === normStr(book.fileName) ||
      cleanTarget === normStr(book.title) ||
      normStr(q.bookTarget) === normStr(book.path)
    ) {
      return true;
    }
  }
  return q.bookTitleNorm !== "" && q.bookTitleNorm === normStr(book.title);
}

interface SrTrainerLemmatizeResult {
  original: string;
  normalized: string;
  changed: boolean;
  isPhrase: boolean;
}

interface SrTrainerPluginApi {
  lemmatizeEnglish?: (rawInput: string) => Promise<SrTrainerLemmatizeResult>;
}

function getSrTrainerPlugin(app: App): SrTrainerPluginApi | null {
  const plugins = (
    app as unknown as {
      plugins?: { plugins?: Record<string, SrTrainerPluginApi> };
    }
  ).plugins?.plugins;
  return plugins?.["my-sr-trainer"] ?? null;
}

function safeCloseModal(modal: Modal) {
  try {
    (modal as unknown as { shouldRestoreSelection?: boolean }).shouldRestoreSelection = false;
    modal.close();
  } catch (e) {
    console.log("Safe modal close:", e);
  }
}

export class JumpToPageModal extends Modal {
  currentPage: number;
  totalPages: number;
  chapterInfoText: string;
  onJumpPage: (page: number) => void;

  constructor(
    app: App,
    currentPage: number,
    totalPages: number,
    chapterInfoText: string,
    onJumpPage: (page: number) => void
  ) {
    super(app);
    (this as unknown as { shouldRestoreSelection?: boolean }).shouldRestoreSelection = false;
    this.currentPage = currentPage;
    this.totalPages = totalPages;
    this.chapterInfoText = chapterInfoText;
    this.onJumpPage = onJumpPage;
  }

  onOpen() {
    (this as unknown as { shouldRestoreSelection?: boolean }).shouldRestoreSelection = false;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("my-epub-modal");

    contentEl.createEl("h3", { text: "🧭 Переход по книге" });

    if (this.chapterInfoText) {
      contentEl.createDiv({
        cls: "my-epub-modal-sub",
        text: this.chapterInfoText,
      });
    }

    const row = contentEl.createDiv("my-epub-modal-row");
    const pageInput = row.createEl("input", {
      cls: "my-epub-input-en",
      type: "number",
      attr: {
        min: "1",
        max: String(this.totalPages),
        step: "1",
        placeholder: `Страница (1 – ${this.totalPages})`,
      },
      value: String(this.currentPage),
    });

    const goBtn = row.createEl("button", {
      cls: "mod-cta my-epub-modal-btn",
      text: "Перейти",
    });

    const sliderWrap = contentEl.createDiv("my-epub-modal-section");
    const pctNow = Math.round((this.currentPage / Math.max(1, this.totalPages)) * 100);
    const sliderLabel = sliderWrap.createDiv({
      cls: "my-epub-modal-label",
      text: `Позиция: стр. ${this.currentPage} из ${this.totalPages} (${pctNow}%)`,
    });

    const rangeInput = sliderWrap.createEl("input", {
      type: "range",
      attr: {
        min: "1",
        max: String(this.totalPages),
        step: "1",
        style: "width: 100%; cursor: pointer;",
      },
      value: String(this.currentPage),
    });

    rangeInput.oninput = () => {
      const p = Math.max(1, Math.min(this.totalPages, Number(rangeInput.value) || 1));
      const pct = Math.round((p / Math.max(1, this.totalPages)) * 100);
      pageInput.value = String(p);
      sliderLabel.setText(`Позиция: стр. ${p} из ${this.totalPages} (${pct}%)`);
    };

    pageInput.oninput = () => {
      const p = Number(pageInput.value);
      if (!pageInput.value.trim() || !Number.isInteger(p) || p < 1 || p > this.totalPages) return;
      const pct = Math.round((p / Math.max(1, this.totalPages)) * 100);
      rangeInput.value = String(p);
      sliderLabel.setText(`Позиция: стр. ${p} из ${this.totalPages} (${pct}%)`);
    };

    let submitted = false;
    const doJump = () => {
      if (submitted) return;
      const raw = Number(pageInput.value);
      if (!pageInput.value.trim() || !Number.isFinite(raw)) {
        new Notice(`Введи номер страницы от 1 до ${this.totalPages}.`);
        return;
      }
      const clamped = Math.max(1, Math.min(this.totalPages, Math.round(raw)));
      submitted = true;
      safeCloseModal(this);
      this.onJumpPage(clamped);
    };

    goBtn.onclick = doJump;
    pageInput.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        doJump();
      }
    };

    window.setTimeout(() => {
      if (!this.modalEl.isConnected) return;
      pageInput.focus();
      pageInput.select();
    }, 40);
  }

  onClose() {
    this.contentEl.empty();
  }
}

export class BookLinkModal extends Modal {
  epubFile: TFile;
  booksFolder: string;
  candidates: BookNoteInfo[];
  allBooks: BookNoteInfo[];
  defaultTitle: string;
  defaultAuthor: string;
  currentPage: number | null;
  totalPages: number | null;
  currentPct: number | null;
  onResolved: (bookNote: BookNoteInfo) => void;

  constructor(
    app: App,
    epubFile: TFile,
    booksFolder: string,
    candidates: BookNoteInfo[],
    allBooks: BookNoteInfo[],
    defaultTitle: string,
    defaultAuthor: string,
    currentPage: number | null,
    totalPages: number | null,
    currentPct: number | null,
    onResolved: (bookNote: BookNoteInfo) => void
  ) {
    super(app);
    (this as unknown as { shouldRestoreSelection?: boolean }).shouldRestoreSelection = false;
    this.epubFile = epubFile;
    this.booksFolder = booksFolder;
    this.candidates = candidates;
    this.allBooks = allBooks;
    this.defaultTitle = defaultTitle;
    this.defaultAuthor = defaultAuthor;
    this.currentPage = currentPage;
    this.totalPages = totalPages;
    this.currentPct = currentPct;
    this.onResolved = onResolved;
  }

  onOpen() {
    (this as unknown as { shouldRestoreSelection?: boolean }).shouldRestoreSelection = false;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("my-epub-modal");

    contentEl.createEl("h3", { text: "📖 Привязка заметки книги" });
    contentEl.createDiv({
      cls: "my-epub-modal-sub",
      text: `Файл: ${this.epubFile.path}`,
    });

    const existingBox = contentEl.createDiv("my-epub-modal-section");
    existingBox.createDiv({
      cls: "my-epub-modal-label",
      text:
        this.candidates.length > 0
          ? "Найдена похожая заметка в «" + this.booksFolder + "»:"
          : "Выбрать существующую заметку из «" + this.booksFolder + "»:",
    });

    if (this.allBooks.length > 0) {
      const row = existingBox.createDiv("my-epub-modal-row");
      const select = row.createEl("select", { cls: "dropdown my-epub-input-flex" });

      const sorted = [...this.allBooks].sort((a, b) => {
        const aCand = this.candidates.some((c) => c.path === a.path) ? 0 : 1;
        const bCand = this.candidates.some((c) => c.path === b.path) ? 0 : 1;
        if (aCand !== bCand) return aCand - bCand;
        const aRead = a.status === "Читаю" ? 0 : 1;
        const bRead = b.status === "Читаю" ? 0 : 1;
        return aRead - bRead || a.title.localeCompare(b.title, "ru", { sensitivity: "base" });
      });

      sorted.forEach((b, idx) => {
        const isCand = this.candidates.some((c) => c.path === b.path);
        const prefix = isCand ? "★ " : b.status === "Читаю" ? "📖 " : "";
        const opt = select.createEl("option", {
          text: `${prefix}${b.title}${b.author ? " — " + b.author : ""} [${b.status}]`,
          value: b.path,
        });
        if (idx === 0) opt.selected = true;
      });

      const linkBtn = row.createEl("button", {
        cls: "mod-cta my-epub-modal-btn",
        text: "Привязать выбранную",
      });

      const confirmConflictBox = existingBox.createDiv({
        cls: "my-epub-conflict-box",
      });
      confirmConflictBox.style.display = "none";

      linkBtn.onclick = async () => {
        const chosen = this.allBooks.find((b) => b.path === select.value);
        if (!chosen) return;

        const existingVal = chosen.bookPropRaw;
        const targetWiki = `[[${this.epubFile.path}]]`;

        if (
          existingVal &&
          existingVal !== targetWiki &&
          extractLinkTarget(existingVal) !== this.epubFile.path
        ) {
          confirmConflictBox.empty();
          confirmConflictBox.style.display = "flex";
          confirmConflictBox.createDiv({
            text: `⚠️ В заметке «${chosen.title}» свойство «книга» уже занято: ${existingVal}. Перезаписать его ссылкой на этот EPUB?`,
          });
          const btnRow = confirmConflictBox.createDiv("my-epub-modal-row");
          const yesBtn = btnRow.createEl("button", {
            cls: "mod-cta my-epub-modal-btn",
            text: "Да, перезаписать",
          });
          const noBtn = btnRow.createEl("button", {
            cls: "my-epub-modal-btn",
            text: "Только для этого сеанса (не менять YAML)",
          });

          yesBtn.onclick = async () => {
            await this.writeBookLinkToFrontmatter(chosen);
          };
          noBtn.onclick = () => {
            this.onResolved(chosen);
            safeCloseModal(this);
          };
          return;
        }

        await this.writeBookLinkToFrontmatter(chosen);
      };
    } else {
      existingBox.createDiv({
        cls: "my-epub-modal-sub",
        text: "В папке ещё нет заметок книг.",
      });
    }

    const createBox = contentEl.createDiv("my-epub-modal-section");
    createBox.createDiv({
      cls: "my-epub-modal-label",
      text: "Или создать новую заметку книги в «" + this.booksFolder + "»:",
    });

    const grid = createBox.createDiv("my-epub-modal-grid");
    const titleInp = grid.createEl("input", {
      type: "text",
      placeholder: "Название книги *",
      value: this.defaultTitle,
    });
    const authorInp = grid.createEl("input", {
      type: "text",
      placeholder: "Автор",
      value: this.defaultAuthor,
    });
    const genreInp = grid.createEl("input", {
      type: "text",
      placeholder: "Жанр (необязательно)",
    });

    const createBtnRow = createBox.createDiv("my-epub-modal-row-end");
    const createBtn = createBtnRow.createEl("button", {
      cls: "my-epub-modal-btn",
      text: "+ Создать заметку книги",
    });

    createBtn.onclick = async () => {
      const title = titleInp.value.trim();
      const author = authorInp.value.trim();
      const genre = genreInp.value.trim();

      if (!title) {
        new Notice("Укажи название книги.");
        return;
      }

      createBtn.disabled = true;
      let resolvedInfo: BookNoteInfo | null = null;
      try {
        await ensureFolderExists(this.app, this.booksFolder);
        const safeBase = title.replace(/[\\/:*?"<>|#^\[\]]/g, "").trim();
        if (!safeBase) throw new Error("Некорректное название книги.");

        const folderPrefix = this.booksFolder.replace(/\/+$/, "");
        let targetPath = `${folderPrefix}/${safeBase}.md`;
        if (this.app.vault.getAbstractFileByPath(targetPath)) {
          const safeAuthor = author.replace(/[\\/:*?"<>|#^\[\]]/g, "").trim();
          if (safeAuthor) {
            targetPath = `${folderPrefix}/${safeBase} (${safeAuthor}).md`;
          }
          if (this.app.vault.getAbstractFileByPath(targetPath)) {
            throw new Error(`Заметка «${targetPath}» уже существует. Выбери её в списке выше.`);
          }
        }

        const wikiLink = `[[${this.epubFile.path}]]`;
        const todayISO = getTodayISO();
        const hasTotal = this.totalPages !== null && this.totalPages > 0;
        const hasRead = this.currentPage !== null && this.currentPage >= 0;
        const hasPct = this.currentPct !== null && this.currentPct >= 0;

        const yamlLines = [
          "---",
          `название: ${JSON.stringify(title)}`,
          `автор: ${JSON.stringify(author)}`,
          `жанр: ${JSON.stringify(genre)}`,
          `статус: "Читаю"`,
          `страниц: ${hasTotal ? this.totalPages : ""}`,
          `прочитано: ${hasRead ? this.currentPage : ""}`,
          `прогресс: ${hasPct ? this.currentPct : ""}`,
          `последнее_чтение: ${JSON.stringify(todayISO)}`,
          `книга: ${JSON.stringify(wikiLink)}`,
          "---",
          "",
          `# ${title}`,
          "",
        ];

        const created = await this.app.vault.create(targetPath, yamlLines.join("\n"));
        resolvedInfo = {
          file: created,
          path: created.path,
          fileName: created.basename,
          title,
          author,
          status: "Читаю",
          bookPropRaw: wikiLink,
          linkedEpubPath: this.epubFile.path,
        };
        new Notice(`Создана и привязана книга «${title}»`);
      } catch (e: unknown) {
        new Notice("Ошибка: " + getErrorMessage(e));
        createBtn.disabled = false;
        return;
      }

      if (resolvedInfo) {
        this.onResolved(resolvedInfo);
        safeCloseModal(this);
      }
    };
  }

  async writeBookLinkToFrontmatter(chosen: BookNoteInfo) {
    const wikiLink = `[[${this.epubFile.path}]]`;
    const todayISO = getTodayISO();
    try {
      await this.app.fileManager.processFrontMatter(chosen.file, (fm) => {
        fm["книга"] = wikiLink;
        if (this.totalPages !== null && this.totalPages > 0) {
          fm["страниц"] = this.totalPages;
        }
        if (this.currentPage !== null && this.currentPage > 0) {
          fm["прочитано"] = this.currentPage;
        }
        if (this.currentPct !== null && this.currentPct >= 0) {
          fm["прогресс"] = this.currentPct;
        }
        fm["последнее_чтение"] = todayISO;
        if (!fm["статус"] || fm["статус"] === "В планах") {
          fm["статус"] = "Читаю";
        }
      });
      chosen.bookPropRaw = wikiLink;
      chosen.linkedEpubPath = this.epubFile.path;
      new Notice(`Книга привязана к заметке «${chosen.title}»`);
    } catch (e: unknown) {
      new Notice("Ошибка записи YAML: " + getErrorMessage(e));
      return;
    }
    this.onResolved(chosen);
    safeCloseModal(this);
  }

  onClose() {
    this.contentEl.empty();
  }
}

// --- 3. Модальное окно «+ Слово» (без поля примера из книги) ---
export class AddWordModal extends Modal {
  plugin: MyEpubPlugin;
  initialWord: string;
  capturedCfi: string | null;
  preselectedBook: BookNoteInfo | null;
  allBooks: BookNoteInfo[];
  selectedVariants: string[] = [];
  translatedGroups: TranslationGroup[] = [];
  existingCards: ExistingWordCard[] = [];

  constructor(
    app: App,
    plugin: MyEpubPlugin,
    initialWord: string,
    capturedCfi: string | null,
    preselectedBook: BookNoteInfo | null,
    allBooks: BookNoteInfo[]
  ) {
    super(app);
    (this as unknown as { shouldRestoreSelection?: boolean }).shouldRestoreSelection = false;
    this.plugin = plugin;
    this.initialWord = initialWord;
    this.capturedCfi = capturedCfi;
    this.preselectedBook = preselectedBook;
    this.allBooks = allBooks;
    configureTranslationCache(app, plugin.manifest?.dir);
  }

  async onOpen() {
    (this as unknown as { shouldRestoreSelection?: boolean }).shouldRestoreSelection = false;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("my-epub-modal");

    const wordsFile = this.resolveWordsFile();
    if (wordsFile) {
      try {
        const raw = await this.app.vault.cachedRead(wordsFile);
        this.existingCards = parseExistingWordsForDuplicates(raw);
      } catch {
        this.existingCards = [];
      }
    }

    const head = contentEl.createDiv("my-epub-word-head");
    head.createSpan({ cls: "my-epub-word-title", text: "Новое слово или выражение" });

    const mainRow = contentEl.createDiv("my-epub-modal-row");
    const enInput = mainRow.createEl("input", {
      cls: "my-epub-input-en",
      type: "text",
      placeholder: "Слово или выражение (EN) *",
      value: this.initialWord,
    });

    const speakBtn = mainRow.createEl("button", {
      cls: "my-epub-modal-btn",
      text: "🔊",
      attr: { title: "Озвучить слово" },
    });
    speakBtn.onclick = () => speakEnglishText(enInput.value);

    const trBtn = mainRow.createEl("button", {
      cls: "my-epub-modal-btn",
      text: "🌐 Перевести",
    });

    const normHint = contentEl.createDiv({
      cls: "my-epub-norm-hint",
      attr: {
        style:
          "display:none;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--text-muted);margin:-2px 2px 2px;",
      },
    });

    const ruInput = contentEl.createEl("input", {
      cls: "my-epub-input-ru",
      type: "text",
      placeholder: "Перевод (RU) *",
    });

    const variantsBox = contentEl.createDiv("my-epub-variants-box");
    variantsBox.style.display = "none";

    const secondRow = contentEl.createDiv("my-epub-modal-row");
    const sourceSelect = secondRow.createEl("select", {
      cls: "dropdown my-epub-source-select",
    });
    sourceSelect.createEl("option", { text: "Источник: без книги", value: "" });

    const sortedBooks = [...this.allBooks].sort((a, b) => {
      const aR = a.status === "Читаю" ? 0 : 1;
      const bR = b.status === "Читаю" ? 0 : 1;
      return aR - bR || a.title.localeCompare(b.title, "ru", { sensitivity: "base" });
    });

    for (const b of sortedBooks) {
      const opt = sourceSelect.createEl("option", {
        text: (b.status === "Читаю" ? "📖 " : "") + b.title,
        value: b.path,
      });
      if (this.preselectedBook && b.path === this.preselectedBook.path) {
        opt.selected = true;
      }
    }

    const addBtn = secondRow.createEl("button", {
      cls: "mod-cta my-epub-modal-btn",
      text: "+ Сохранить",
    });

    const dupHint = contentEl.createDiv("my-epub-dup-hint");
    dupHint.style.display = "none";

    const showDup = (list: ExistingWordCard[]) => {
      dupHint.empty();
      if (!list.length) {
        dupHint.style.display = "none";
        return;
      }
      dupHint.style.display = "block";
      list.slice(0, 3).forEach((c) => {
        dupHint.createDiv({
          text: `⚠️ Уже есть в базе: ${c.front} ::: ${c.back} (строка ${c.lineNumber})`,
        });
      });
    };

    const checkDuplicatesLive = () => {
      const k = wordKey(enInput.value);
      showDup(k ? this.existingCards.filter((c) => c.key === k) : []);
    };
    checkDuplicatesLive();

    let pendingKey: string | null = null;
    const resetPending = () => {
      pendingKey = null;
      addBtn.setText("+ Сохранить");
    };

    const applySelectedVariants = () => {
      ruInput.value = this.selectedVariants.join("; ");
      resetPending();
    };

    const renderVariants = (groups: TranslationGroup[]) => {
      variantsBox.empty();
      if (!groups.length) {
        variantsBox.style.display = "none";
        return;
      }
      variantsBox.style.display = "flex";
      for (const g of groups) {
        const row = variantsBox.createDiv("my-epub-variant-row");
        row.createSpan({ cls: "my-epub-variant-pos", text: g.pos });
        for (const term of g.terms) {
          const chip = row.createEl("button", {
            cls: "my-epub-variant-chip",
            text: term,
          });
          const paint = () => {
            chip.toggleClass("is-selected", this.selectedVariants.includes(term));
          };
          chip.onclick = () => {
            this.selectedVariants = this.selectedVariants.includes(term)
              ? this.selectedVariants.filter((x) => x !== term)
              : [...this.selectedVariants, term];
            paint();
            applySelectedVariants();
          };
          paint();
        }
      }
    };

    let translateSeq = 0;
    let userEditedEn = false;

    const doTranslate = async () => {
      const en = enInput.value.trim();
      if (!en) {
        new Notice("Сначала впиши английское слово или выражение.");
        enInput.focus();
        return;
      }
      const mySeq = ++translateSeq;
      trBtn.disabled = true;
      trBtn.setText("⏳...");
      try {
        const groups = await fetchTranslations(en);
        if (!this.modalEl.isConnected || mySeq !== translateSeq || enInput.value.trim() !== en) return;
        if (!groups.length) {
          new Notice("Переводов не найдено — впиши вручную.");
          this.translatedGroups = [];
          this.selectedVariants = [];
          renderVariants([]);
          return;
        }
        this.translatedGroups = groups;
        this.selectedVariants = [];
        const firstTerm = groups[0]?.terms?.[0];
        if (groups.length === 1 && firstTerm) {
          this.selectedVariants = [firstTerm];
          applySelectedVariants();
        }
        renderVariants(groups);
      } catch (e: unknown) {
        if (!this.modalEl.isConnected || mySeq !== translateSeq) return;
        new Notice("Не удалось получить перевод: " + getErrorMessage(e) + ". Впиши вручную.");
      } finally {
        if (this.modalEl.isConnected && mySeq === translateSeq) {
          trBtn.disabled = false;
          trBtn.setText("🌐 Перевести");
        }
      }
    };

    const showNormHint = (originalWord: string) => {
      normHint.empty();
      normHint.style.display = "flex";
      normHint.createSpan({ text: `Приведено из «${originalWord}»` });
      const revertBtn = normHint.createEl("button", {
        text: "Вернуть исходное",
        attr: {
          type: "button",
          style:
            "appearance:none;border:none;background:transparent;padding:0;margin:0;color:var(--text-accent);font-size:inherit;cursor:pointer;text-decoration:underline;text-underline-offset:2px;",
        },
      });
      revertBtn.onclick = () => {
        userEditedEn = true;
        enInput.value = originalWord;
        normHint.style.display = "none";
        resetPending();
        this.translatedGroups = [];
        this.selectedVariants = [];
        renderVariants([]);
        checkDuplicatesLive();
        void doTranslate();
      };
    };

    enInput.oninput = () => {
      userEditedEn = true;
      normHint.style.display = "none";
      resetPending();
      this.translatedGroups = [];
      this.selectedVariants = [];
      renderVariants([]);
      checkDuplicatesLive();
    };

    ruInput.oninput = () => resetPending();

    const submitWord = async () => {
      if (addBtn.disabled) return;
      const en = enInput.value.trim().replace(/\s+/g, " ");
      const ru = ruInput.value.trim().replace(/\s+/g, " ");
      const chosenBook = this.allBooks.find((b) => b.path === sourceSelect.value) || null;

      if (!en || !ru) {
        new Notice("Заполни и английское слово, и русский перевод.");
        return;
      }

      const targetWordsFile = this.resolveWordsFile();
      if (!targetWordsFile) {
        new Notice(
          `Файл словаря «${this.plugin.settings.wordsFilePath || "Words Cards"}» не найден в хранилище.`
        );
        return;
      }

      addBtn.disabled = true;
      let savedSuccessfully = false;
      let noticeText = "";

      try {
        const freshContent = await this.app.vault.read(targetWordsFile);
        const freshCards = parseExistingWordsForDuplicates(freshContent);
        const k = wordKey(en);
        const same = freshCards.filter((c) => c.key === k);

        if (same.length) {
          showDup(same);
          const exact = same.some((c) => normText(c.back) === normText(ru));
          if (exact) {
            new Notice("Такая карточка с этим переводом уже есть — дубликат не добавлен.");
            addBtn.disabled = false;
            return;
          }
          const pk = `${k}|${normText(ru)}`;
          if (pendingKey !== pk) {
            pendingKey = pk;
            addBtn.setText("Всё равно добавить");
            new Notice(
              "Слово уже есть с другим переводом. Нажми ещё раз, если хочешь добавить ещё одну карточку."
            );
            addBtn.disabled = false;
            return;
          }
        }

        const front = en;
        let backWithSource = ru;
        if (chosenBook) {
          const cleanCfi = sanitizeCfiForLink(this.capturedCfi);
          const wiki = cleanCfi
            ? `[[${chosenBook.fileName}#${cleanCfi}|${chosenBook.fileName}]]`
            : `[[${chosenBook.fileName}]]`;
          backWithSource = `${ru} · ${wiki}`;
        }

        const prefix = freshContent.length > 0 && !freshContent.endsWith("\n") ? "\n" : "";
        await this.app.vault.append(targetWordsFile, `${prefix}${front} ::: ${backWithSource}\n`);

        savedSuccessfully = true;
        noticeText = `✓ Добавлено: ${front} ::: ${ru}${chosenBook ? " (" + chosenBook.title + ")" : ""}`;
      } catch (e: unknown) {
        new Notice("Ошибка добавления: " + getErrorMessage(e));
        addBtn.disabled = false;
        return;
      }

      if (savedSuccessfully) {
        new Notice(noticeText);
        safeCloseModal(this);
      }
    };

    trBtn.onclick = doTranslate;
    addBtn.onclick = submitWord;
    enInput.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void doTranslate();
      }
    };
    ruInput.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void submitWord();
      }
    };

const startInitialLookup = async () => {
      if (!this.initialWord) {
        window.setTimeout(() => enInput.focus(), 40);
        return;
      }

      let activeWord = this.initialWord;
      const shouldAutoNormalize = this.plugin.settings.autoNormalizeWord !== false;
      const srPlugin = shouldAutoNormalize ? getSrTrainerPlugin(this.app) : null;

      if (srPlugin && typeof srPlugin.lemmatizeEnglish === "function") {
        trBtn.disabled = true;
        trBtn.setText("⏳...");
        try {
          const res = await srPlugin.lemmatizeEnglish(this.initialWord);
          if (!this.modalEl.isConnected || userEditedEn) return;
          if (res.changed && res.normalized.trim()) {
            activeWord = res.normalized.trim();
            enInput.value = activeWord;
            checkDuplicatesLive();
            showNormHint(res.original);
          }
        } catch {
          // Если сервис словаря недоступен — оставляем исходную форму
        } finally {
          if (this.modalEl.isConnected && translateSeq === 0) {
            trBtn.disabled = false;
            trBtn.setText("🌐 Перевести");
          }
        }
      }

      if (!this.modalEl.isConnected || userEditedEn) return;
      if (this.plugin.settings.autoSpeakOnTranslate) {
        speakEnglishText(activeWord);
      }
      void doTranslate();
    };

    void startInitialLookup();
  }

  resolveWordsFile(): TFile | null {
    const rawPath = (this.plugin.settings.wordsFilePath || "Words Cards").trim();
    const direct = this.app.vault.getAbstractFileByPath(rawPath);
    if (direct instanceof TFile) return direct;
    const withMd = this.app.vault.getAbstractFileByPath(
      rawPath.endsWith(".md") ? rawPath : `${rawPath}.md`
    );
    if (withMd instanceof TFile) return withMd;
    const dest = this.app.metadataCache.getFirstLinkpathDest(rawPath, "");
    if (dest instanceof TFile) return dest;
    return null;
  }

  onClose() {
    this.contentEl.empty();
  }
}

export class AddQuoteModal extends Modal {
  plugin: MyEpubPlugin;
  initialQuote: string;
  capturedCfi: string | null;
  preselectedBook: BookNoteInfo | null;
  allBooks: BookNoteInfo[];
  existingQuotes: ExistingQuoteRecord[] = [];

  constructor(
    app: App,
    plugin: MyEpubPlugin,
    initialQuote: string,
    capturedCfi: string | null,
    preselectedBook: BookNoteInfo | null,
    allBooks: BookNoteInfo[]
  ) {
    super(app);
    (this as unknown as { shouldRestoreSelection?: boolean }).shouldRestoreSelection = false;
    this.plugin = plugin;
    this.initialQuote = initialQuote;
    this.capturedCfi = capturedCfi;
    this.preselectedBook = preselectedBook;
    this.allBooks = allBooks;
  }

  async onOpen() {
    (this as unknown as { shouldRestoreSelection?: boolean }).shouldRestoreSelection = false;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("my-epub-modal");

    const quotesPath = (this.plugin.settings.quotesFilePath || "Знания/Цитаты из книг.md").trim();
    const existingFile = this.app.vault.getAbstractFileByPath(quotesPath);
    if (existingFile instanceof TFile) {
      try {
        const raw = await this.app.vault.cachedRead(existingFile);
        this.existingQuotes = parseExistingQuotesForDuplicates(raw);
      } catch {
        this.existingQuotes = [];
      }
    }

    const head = contentEl.createDiv("my-epub-word-head");
    head.createSpan({ cls: "my-epub-word-title", text: "✍️ Новая цитата из книги" });

    const bookRow = contentEl.createDiv("my-epub-modal-row");
    const bookSel = bookRow.createEl("select", { cls: "dropdown my-epub-input-flex" });

    const sortedBooks = [...this.allBooks].sort((a, b) => {
      const aR = a.status === "Читаю" ? 0 : 1;
      const bR = b.status === "Читаю" ? 0 : 1;
      return aR - bR || a.title.localeCompare(b.title, "ru", { sensitivity: "base" });
    });

    for (const b of sortedBooks) {
      const authorPart = b.author ? ` — ${b.author}` : "";
      const opt = bookSel.createEl("option", {
        text: `${b.title}${authorPart} [${b.status}]`,
        value: b.path,
      });
      if (this.preselectedBook && b.path === this.preselectedBook.path) {
        opt.selected = true;
      }
    }

    const textArea = contentEl.createEl("textarea", {
      cls: "my-epub-quote-textarea",
      attr: {
        rows: "4",
        placeholder: "Текст цитаты из книги *",
      },
    });
    textArea.value = this.initialQuote;

    const dupHint = contentEl.createDiv("my-epub-dup-hint");
    dupHint.style.display = "none";

    const btnRow = contentEl.createDiv("my-epub-modal-row-end");
    const saveBtn = btnRow.createEl("button", {
      cls: "mod-cta my-epub-modal-btn",
      text: "+ Сохранить цитату",
    });

    let pendingQuoteKey: string | null = null;
    const resetPending = () => {
      pendingQuoteKey = null;
      saveBtn.setText("+ Сохранить цитату");
    };

    const getChosenBook = (): BookNoteInfo | null => {
      return this.allBooks.find((b) => b.path === bookSel.value) || this.preselectedBook;
    };

    const showDupQuotes = (dups: ExistingQuoteRecord[]) => {
      dupHint.empty();
      if (!dups.length) {
        dupHint.style.display = "none";
        return;
      }
      dupHint.style.display = "block";
      dups.slice(0, 2).forEach((q) => {
        const preview = q.text.length > 75 ? q.text.slice(0, 74) + "…" : q.text;
        dupHint.createDiv({
          text: `⚠️ Такая цитата уже есть в этой книге (строка ${q.lineNumber}): «${preview}»`,
        });
      });
    };

    const checkDuplicatesLive = () => {
      const chosenBook = getChosenBook();
      const nk = normText(textArea.value);
      if (!nk || !chosenBook) {
        showDupQuotes([]);
        return;
      }
      const matches = this.existingQuotes.filter(
        (q) => q.normKey === nk && isQuoteInSelectedBook(q, chosenBook)
      );
      showDupQuotes(matches);
    };
    checkDuplicatesLive();

    textArea.oninput = () => {
      resetPending();
      checkDuplicatesLive();
    };
    bookSel.onchange = () => {
      resetPending();
      checkDuplicatesLive();
    };

    const submitQuote = async () => {
      if (saveBtn.disabled) return;
      const textVal = textArea.value.trim();
      if (!textVal) {
        new Notice("Введи текст цитаты.");
        textArea.focus();
        return;
      }

      const chosenBook = getChosenBook();
      if (!chosenBook) {
        new Notice("Сначала выбери книгу.");
        return;
      }

      saveBtn.disabled = true;
      let savedOk = false;
      try {
        const qFile = await ensureQuotesFile(this.app, quotesPath);
        const freshContent = await this.app.vault.read(qFile);
        const freshQuotes = parseExistingQuotesForDuplicates(freshContent);
        const nk = normText(textVal);
        const sameInBook = freshQuotes.filter(
          (q) => q.normKey === nk && isQuoteInSelectedBook(q, chosenBook)
        );

        if (sameInBook.length > 0) {
          showDupQuotes(sameInBook);
          const pk = `${chosenBook.path}|${nk}`;
          if (pendingQuoteKey !== pk) {
            pendingQuoteKey = pk;
            saveBtn.setText("Всё равно добавить");
            new Notice(
              "Эта цитата уже есть в выбранной книге. Нажми ещё раз, если всё равно хочешь сохранить."
            );
            saveBtn.disabled = false;
            return;
          }
        }

        const todayISO = getTodayISO();
        const cleanLink = encodeInline(`[[${chosenBook.path}]]`);
        const cleanTitle = encodeInline(chosenBook.title);
        const cleanText = encodeInline(textVal);
        const cleanQuoteCfi = sanitizeCfiForLink(this.capturedCfi) || this.capturedCfi?.trim() || "";
        const posPart = cleanQuoteCfi
          ? ` (позиция:: ${encodeInline(cleanQuoteCfi)})`
          : "";

        const entryLine = `\n- (категория:: Книга) (книга_ссылка:: ${cleanLink}) (книга:: ${cleanTitle}) (дата:: ${todayISO})${posPart} (цитата:: ${cleanText})`;
        await this.app.vault.append(qFile, entryLine);
        savedOk = true;
      } catch (e: unknown) {
        new Notice("Ошибка сохранения цитаты: " + getErrorMessage(e));
        saveBtn.disabled = false;
        return;
      }

      if (savedOk) {
        new Notice(`✓ Цитата сохранена в «${chosenBook.title}»`);
        safeCloseModal(this);
      }
    };

    saveBtn.onclick = submitQuote;
    textArea.onkeydown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        void submitQuote();
      }
    };
  }

  onClose() {
    this.contentEl.empty();
  }
}
