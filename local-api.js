/* Biblioteca APK — camada local.
 * O cliente é o mesmo bundle compilado do espaço (visual idêntico).
 * No espaço, ele chama POST ./actions; aqui interceptamos essa chamada
 * e executamos as mesmas ações localmente, com os dados guardados no
 * IndexedDB do aparelho (livros, prateleiras, listas, arquivos do
 * leitor, marcadores, perfil (com metas de leitura), amigos e dias
 * de leitura).
 * Busca de livros e foto de autor continuam online (Open Library,
 * Google Books e Wikipedia), como no espaço.
 */
(function () {
  "use strict";
  var nativeFetch = window.fetch.bind(window);

  /* ---------- IndexedDB ---------- */
  var dbPromise = null;
  function openDb() {
    if (!dbPromise) {
      dbPromise = new Promise(function (resolve, reject) {
        var req = indexedDB.open("biblioteca-app", 1);
        req.onupgradeneeded = function () {
          var db = req.result;
          if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
          if (!db.objectStoreNames.contains("blobs")) db.createObjectStore("blobs");
        };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
      });
    }
    return dbPromise;
  }
  function idb(store, mode, fn) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(store, mode);
        var req = fn(tx.objectStore(store));
        tx.oncomplete = function () { resolve(req && req.result); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error); };
      });
    });
  }
  var kvGet = function (k) { return idb("kv", "readonly", function (s) { return s.get(k); }); };
  var kvPut = function (k, v) { return idb("kv", "readwrite", function (s) { return s.put(v, k); }); };
  var blobGet = function (k) { return idb("blobs", "readonly", function (s) { return s.get(k); }); };
  var blobPut = function (k, v) { return idb("blobs", "readwrite", function (s) { return s.put(v, k); }); };
  var blobDel = function (k) { return idb("blobs", "readwrite", function (s) { return s.delete(k); }); };

  function emptyState() {
    return {
      seq: { book: 0, shelf: 0, list: 0, file: 0, bookmark: 0, friend: 0, friendBook: 0 },
      books: [], authors: [], shelves: [], lists: [], files: [], bookmarks: [],
      profile: { displayName: "", username: "", avatarUrl: null, shelfBookIds: [],
        annualGoalBooks: null, weeklyGoalDays: null },
      friends: [], readingDays: [],
    };
  }
  /* Meta válida: inteiro na faixa, ou null (sem meta). Igual ao servidor. */
  function validGoal(value, max) {
    return Number.isInteger(value) && value >= 1 && value <= max ? value : null;
  }
  var stateCache = null;
  var queue = Promise.resolve();
  function loadState() {
    if (stateCache) return Promise.resolve(stateCache);
    return kvGet("state").then(function (saved) {
      stateCache = saved && typeof saved === "object" ? Object.assign(emptyState(), saved) : emptyState();
      /* Estados antigos (pré-metas) não têm annualGoalBooks/weeklyGoalDays
         no perfil: completa sem tocar nos demais dados guardados. */
      stateCache.profile = Object.assign(emptyState().profile, stateCache.profile || {});
      stateCache.profile.annualGoalBooks = validGoal(stateCache.profile.annualGoalBooks, 1000);
      stateCache.profile.weeklyGoalDays = validGoal(stateCache.profile.weeklyGoalDays, 7);
      if (!Array.isArray(stateCache.profile.shelfBookIds)) stateCache.profile.shelfBookIds = [];
      return stateCache;
    }).catch(function () {
      stateCache = emptyState();
      return stateCache;
    });
  }
  /* Executa uma ação com acesso ao estado e grava no fim (serializado). */
  function withState(fn) {
    var run = queue.then(function () {
      return loadState().then(function (st) {
        return Promise.resolve(fn(st)).then(function (result) {
          return kvPut("state", st).then(function () { return result; });
        });
      });
    });
    queue = run.catch(function () {});
    return run;
  }

  /* ---------- utilidades (mesmas regras do servidor do espaço) ---------- */
  function nowIso() { return new Date().toISOString(); }
  function today() { return nowIso().slice(0, 10); }
  function normalizeName(name) {
    return String(name || "").normalize("NFD").replace(/[̀-ͯ]/g, "")
      .toLowerCase().replace(/\s+/g, " ").trim();
  }
  function detectKind(name, mime) {
    var lower = String(name || "").toLowerCase();
    mime = String(mime || "");
    if (mime === "application/pdf" || lower.endsWith(".pdf")) return "pdf";
    if (mime === "application/epub+zip" || lower.endsWith(".epub")) return "epub";
    if (mime.indexOf("text/") === 0 || lower.endsWith(".txt") || lower.endsWith(".md")) return "txt";
    return null;
  }
  function base64ToBytes(b64) {
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  function imageDataUrl(args, what) {
    var ok = ["image/jpeg", "image/png", "image/webp", "image/gif"];
    if (ok.indexOf(args.mime) < 0) throw new Error("A " + what + " precisa ser JPG, PNG, WebP ou GIF.");
    var bytes = base64ToBytes(args.dataBase64);
    if (bytes.byteLength === 0 || bytes.byteLength > 8 * 1024 * 1024) {
      throw new Error("Imagem grande demais (máx. 8 MB).");
    }
    return "data:" + args.mime + ";base64," + args.dataBase64;
  }
  function findBook(st, id) { return st.books.find(function (b) { return b.id === id; }); }

  /* ---------- busca online (Open Library + Google Books) ---------- */
  var searchCache = new Map();
  var coverBySourceKey = new Map();

  var STOP = {de:1,do:1,da:1,dos:1,das:1,o:1,a:1,os:1,as:1,um:1,uma:1,e:1,em:1,no:1,na:1,nos:1,nas:1,por:1,para:1,com:1,sem:1,que:1,ao:1,aos:1,se:1,sua:1,seu:1};
  function cleanText(raw) {
    var s = String(raw == null ? "" : raw);
    var fixes = [[/mist�rios/gi,"mistérios"],[/hist�ria/gi,"história"],[/mem�ria/gi,"memória"],[/vit�ria/gi,"vitória"],[/gl�ria/gi,"glória"],[/di�rio/gi,"diário"],[/forma��o/gi,"formação"],[/cora��o/gi,"coração"],[/li��o/gi,"lição"],[/�{2,}/g,"çã"],[/�/g,""]];
    fixes.forEach(function (f) { s = s.replace(f[0], f[1]); });
    s = s.replace(/\s+/g, " ").trim();
    var letters = s.replace(/[^A-Za-zÀ-ÿ]/g, "");
    if (letters.length > 3 && letters === letters.toUpperCase()) {
      s = s.toLowerCase().replace(/(^|[:.!?]\s+)([a-zà-ÿ])/g, function (m, p, c) { return p + c.toUpperCase(); });
    }
    return s;
  }
  function fixYear(first, years) {
    var now = new Date().getFullYear() + 1;
    var ys = Array.from(new Set((years || []).filter(function (y) { return isFinite(y) && y >= 1400 && y <= now; }))).sort(function (a,b){return a-b;});
    while (ys.length >= 3 && ys[1] - ys[0] > 20) ys = ys.slice(1);
    if (ys.length) return ys[0];
    return first && first >= 1400 && first <= now ? first : null;
  }
  function sigTokens(q) {
    return normalizeName(q).split(/[^a-z0-9]+/).filter(function (t) { return t.length >= 3 || (t.length === 2 && !STOP[t]); });
  }
  function tokensMatch(tokens, text) {
    if (!tokens.length) return true;
    var words = normalizeName(text).split(/[^a-z0-9]+/).filter(Boolean);
    return tokens.every(function (tok) { return words.some(function (w) { return w.indexOf(tok) === 0 || tok.indexOf(w) === 0; }); });
  }
  function searchBooks(args) {
    var rawQuery = cleanText(args.query || "");
    var page = args.page || 0;
    var PAGE_SIZE = 24;
    var isbnDigits = rawQuery.replace(/[-\s]/g, "");
    var isIsbn = /^(97[89])?\d{9}[\dXx]$/.test(isbnDigits) || /^97[89]\d{10}$/.test(isbnDigits);
    var cacheKey = "v2:" + (isIsbn ? "isbn:" : "") + normalizeName(rawQuery);
    var cached = searchCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) {
      return Promise.resolve(pageOf(cached.results, page, PAGE_SIZE, null));
    }
    var queryNorm = normalizeName(rawQuery);
    var tokens = sigTokens(rawQuery);
    function scoreOf(title, author, language, hasCover, editions) {
      var t = normalizeName(title), a = normalizeName(author), score = 0;
      if (isIsbn) score += 50;
      if (t === queryNorm) score += 200;
      else if (t.indexOf(queryNorm) === 0) score += 90;
      else if (tokensMatch(tokens, title)) score += 60;
      if (a === queryNorm) score += 150;
      else if (a && tokensMatch(tokens, author)) score += 45;
      if (language === "por") score += 20;
      if (hasCover) score += 15;
      score += Math.min(12, Math.log10(editions + 1) * 6);
      return score;
    }
    function relevant(title, author) {
      return isIsbn || tokensMatch(tokens, title) || tokensMatch(tokens, author) || tokensMatch(tokens, title + " " + author);
    }
    var pool = [];
    var error = null;
    var fields = "key,title,author_name,cover_i,cover_edition_key,first_publish_year,publish_year,number_of_pages_median,ratings_average,language,isbn,edition_count";
    var urls = isIsbn
      ? ["https://openlibrary.org/search.json?q=" + encodeURIComponent("isbn:" + isbnDigits) + "&limit=20&fields=" + fields]
      : [
          "https://openlibrary.org/search.json?title=" + encodeURIComponent(rawQuery) + "&limit=50&fields=" + fields,
          "https://openlibrary.org/search.json?author=" + encodeURIComponent(rawQuery) + "&limit=50&fields=" + fields,
          "https://openlibrary.org/search.json?q=" + encodeURIComponent(rawQuery) + "&limit=50&fields=" + fields,
        ];
    return Promise.allSettled(urls.map(function (u) {
      return nativeFetch(u).then(function (res) {
        if (!res.ok) throw new Error("Open Library respondeu " + res.status);
        return res.json();
      });
    })).then(function (settled) {
      var anyOk = false;
      settled.forEach(function (r) {
        if (r.status !== "fulfilled") { error = "Busca indisponível agora."; return; }
        anyOk = true;
        ((r.value && r.value.docs) || []).forEach(function (doc) {
          var title = cleanText(doc.title || "");
          if (!title) return;
          var author = cleanText((doc.author_name || []).join(", "));
          if (!relevant(title, author)) return;
          var language = doc.language && doc.language.indexOf("por") >= 0 ? "por" : ((doc.language || [])[0] || null);
          var editions = doc.edition_count || 0;
          pool.push({
            sourceKey: doc.key || title + "|" + author,
            title: title, author: author,
            year: fixYear(doc.first_publish_year || null, doc.publish_year),
            pages: doc.number_of_pages_median || null,
            coverId: doc.cover_i || null,
            coverUrl: doc.cover_i
              ? "https://covers.openlibrary.org/b/id/" + doc.cover_i + "-M.jpg"
              : doc.cover_edition_key
                ? "https://covers.openlibrary.org/b/olid/" + doc.cover_edition_key + "-M.jpg"
                : null,
            rating: doc.ratings_average ? Math.round(doc.ratings_average * 10) / 10 : null,
            language: language,
            isbn: (doc.isbn || [])[0] || null,
            score: scoreOf(title, author, language, Boolean(doc.cover_i || doc.cover_edition_key), editions),
            editions: editions,
          });
        });
      });
      if (anyOk) error = null;
      if (pool.length >= 8) return null;
      var gq = encodeURIComponent(isIsbn ? "isbn:" + isbnDigits : 'intitle:"' + rawQuery + '"');
      return nativeFetch("https://www.googleapis.com/books/v1/volumes?q=" + gq + "&maxResults=20&printType=books&langRestrict=pt")
        .then(function (res) { return res.ok ? res.json() : null; })
        .then(function (data) {
          ((data && data.items) || []).forEach(function (item) {
            var v = item.volumeInfo;
            if (!v || !v.title) return;
            var title = cleanText(v.title);
            var author = cleanText((v.authors || []).join(", "));
            if (!relevant(title, author)) return;
            var yearNum = v.publishedDate ? parseInt(v.publishedDate.slice(0, 4), 10) : NaN;
            var thumb = (v.imageLinks && (v.imageLinks.thumbnail || v.imageLinks.smallThumbnail)) || null;
            var language = v.language === "pt" ? "por" : (v.language || null);
            pool.push({
              sourceKey: "google:" + (item.id || title + "|" + author),
              title: title, author: author,
              year: fixYear(Number.isFinite(yearNum) ? yearNum : null),
              pages: v.pageCount || null,
              coverId: null,
              coverUrl: thumb ? thumb.replace(/^http:/, "https:") : null,
              rating: v.averageRating || null,
              language: language,
              isbn: (v.industryIdentifiers && v.industryIdentifiers[0] && v.industryIdentifiers[0].identifier) || null,
              score: scoreOf(title, author, language, Boolean(thumb), 1),
              editions: 1,
            });
          });
        })
        .catch(function () { /* complemento opcional */ });
    }).then(function () {
      var byKey = new Map();
      pool.forEach(function (r) {
        var key = normalizeName(r.title) + "|" + normalizeName(r.author);
        var prev = byKey.get(key);
        if (!prev || r.score > prev.score) byKey.set(key, r);
      });
      var byTitle = new Map();
      byKey.forEach(function (r) {
        var k = normalizeName(r.title);
        if (!byTitle.has(k)) byTitle.set(k, []);
        byTitle.get(k).push(r);
      });
      var results = [];
      byTitle.forEach(function (group) {
        if (group.length === 1) { results.push(group[0]); return; }
        var sorted = group.slice().sort(function (a, b) { return b.score - a.score; });
        var best = sorted[0];
        results.push(best);
        sorted.slice(1).forEach(function (r) {
          var weak = r.editions <= 1 && !r.coverUrl;
          var strongBest = best.editions >= 3 || Boolean(best.coverUrl);
          if (!(weak && strongBest)) results.push(r);
        });
      });
      results.sort(function (a, b) { return b.score - a.score; });
      results.forEach(function (r) { if (r.coverUrl) coverBySourceKey.set(r.sourceKey, r.coverUrl); });
      if (results.length) searchCache.set(cacheKey, { at: Date.now(), results: results });
      return pageOf(results, page, PAGE_SIZE, results.length ? null : error);
    });
  }
  function pageOf(pool, page, size, error) {
    return {
      results: pool.slice(page * size, (page + 1) * size).map(function (r) {
        return {
          sourceKey: r.sourceKey, title: r.title, author: r.author, year: r.year,
          pages: r.pages, coverId: r.coverId, coverUrl: r.coverUrl,
          rating: r.rating, language: r.language, isbn: r.isbn,
        };
      }),
      total: pool.length,
      hasMore: (page + 1) * size < pool.length,
      error: error,
    };
  }

  /* ---------- foto de autor (Wikipedia, depois Open Library) ---------- */
  var WRITER_HINT = /escritor|escritora|autor|autora|poeta|romancista|novelista|contista|cronista|dramaturg|writer|author|novelist|poet|playwright/i;
  /* Confere se a URL é mesmo uma imagem utilizável (sem placeholder). */
  function imageOk(url) {
    return nativeFetch(url).then(function (res) {
      if (!res.ok) return false;
      var type = (res.headers.get("content-type") || "").split(";")[0].trim();
      if (type.indexOf("image/") !== 0) return false;
      return res.arrayBuffer().then(function (buf) { return buf.byteLength > 3000; });
    }).catch(function () { return false; });
  }
  function wikipediaPhoto(name) {
    var langs = ["pt", "en"];
    var step = function (i) {
      if (i >= langs.length) return Promise.resolve(null);
      var title = encodeURIComponent(name.trim().replace(/\s+/g, "_"));
      return nativeFetch("https://" + langs[i] + ".wikipedia.org/api/rest_v1/page/summary/" + title, {
        headers: { accept: "application/json" },
      }).then(function (res) { return res.ok ? res.json() : null; }).then(function (data) {
        if (!data || data.type !== "standard" || !data.thumbnail || !data.thumbnail.source) return step(i + 1);
        if (!data.title || normalizeName(data.title) !== normalizeName(name)) return step(i + 1);
        if (!WRITER_HINT.test((data.description || "") + " " + (data.extract || ""))) return step(i + 1);
        // Miniatura maior quando existe; senão a original (como no espaço,
        // que só guarda a imagem se o download der certo).
        var bigger = data.thumbnail.source.replace(/\/\d+px-/, "/660px-");
        return imageOk(bigger).then(function (ok) {
          return ok ? bigger : data.thumbnail.source;
        });
      }).catch(function () { return step(i + 1); });
    };
    return step(0);
  }
  function openLibraryPhoto(name) {
    return nativeFetch("https://openlibrary.org/search/authors.json?q=" + encodeURIComponent(name) + "&limit=8")
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) {
        var doc = ((data && data.docs) || []).find(function (d) {
          return d.key && d.name && normalizeName(d.name) === normalizeName(name);
        });
        if (!doc) return null;
        var url = "https://covers.openlibrary.org/a/olid/" + doc.key + "-L.jpg";
        return imageOk(url).then(function (ok) { return ok ? url : null; });
      })
      .catch(function () { return null; });
  }

  /* ---------- ações ---------- */
  var actions = {
    getLibrary: function () {
      return withState(function (st) {
        var books = st.books.slice()
          .sort(function (a, b) { return b.updatedAt.localeCompare(a.updatedAt); })
          .map(function (b) {
            return {
              id: b.id, title: b.title, author: b.author, year: b.year, pages: b.pages,
              coverUrl: b.coverUrl, status: b.status, rating: b.rating, review: b.review,
              currentPage: b.currentPage, startedAt: b.startedAt, finishedAt: b.finishedAt,
              shelfIds: b.shelfIds.slice(), createdAt: b.createdAt, updatedAt: b.updatedAt,
            };
          });
        var files = st.files.slice().sort(function (a, b) {
          var la = a.lastOpenedAt || "", lb = b.lastOpenedAt || "";
          return lb.localeCompare(la) || b.createdAt.localeCompare(a.createdAt);
        }).map(function (f) {
          return {
            id: f.id, bookId: f.bookId, name: f.name, kind: f.kind, size: f.size,
            progress: f.progress, position: f.position,
            lastOpenedAt: f.lastOpenedAt, createdAt: f.createdAt,
          };
        });
        var readingDays = Array.from(new Set(st.readingDays.concat(
          st.files.map(function (f) { return f.lastOpenedAt && f.lastOpenedAt.slice(0, 10); })
            .filter(Boolean)
        ))).sort();
        return {
          books: books,
          authors: st.authors.map(function (a) {
            return { name: a.name, photoUrl: a.photoUrl, source: a.source };
          }),
          shelves: st.shelves.slice().sort(function (a, b) { return a.id - b.id; }).map(function (sh) {
            return {
              id: sh.id, name: sh.name, color: sh.color,
              count: st.books.filter(function (b) { return b.shelfIds.indexOf(sh.id) >= 0; }).length,
            };
          }),
          lists: st.lists.slice()
            .sort(function (a, b) { return (b.updatedAt || "").localeCompare(a.updatedAt || ""); })
            .map(function (l) {
              return { id: l.id, name: l.name, description: l.description, bookIds: l.bookIds.slice() };
            }),
          files: files,
          bookmarks: st.bookmarks.slice()
            .sort(function (a, b) { return b.createdAt.localeCompare(a.createdAt); })
            .map(function (m) {
              return {
                id: m.id, fileId: m.fileId, label: m.label, position: m.position,
                progress: m.progress, createdAt: m.createdAt,
              };
            }),
          profile: {
            displayName: st.profile.displayName, username: st.profile.username,
            avatarUrl: st.profile.avatarUrl,
            annualGoalBooks: validGoal(st.profile.annualGoalBooks, 1000),
            weeklyGoalDays: validGoal(st.profile.weeklyGoalDays, 7),
            shelfBookIds: st.profile.shelfBookIds.filter(function (id) { return findBook(st, id); }),
          },
          friends: st.friends.slice().sort(function (a, b) { return a.id - b.id; }).map(function (f) {
            return {
              id: f.id, name: f.name, username: f.username, avatarUrl: f.avatarUrl,
              books: f.books.slice().sort(function (a, b) { return b.id - a.id; }).map(function (b) {
                return {
                  id: b.id, title: b.title, author: b.author, status: b.status,
                  rating: b.rating, coverUrl: b.coverUrl,
                };
              }),
            };
          }),
          readingDays: readingDays,
        };
      });
    },

    searchBooks: function (args) { return searchBooks(args); },

    addBook: function (args) {
      return withState(function (st) {
        var coverUrl = null;
        if (args.coverId) coverUrl = "https://covers.openlibrary.org/b/id/" + args.coverId + "-L.jpg";
        else if (args.sourceKey && coverBySourceKey.has(args.sourceKey)) {
          coverUrl = coverBySourceKey.get(args.sourceKey);
        }
        var book = {
          id: ++st.seq.book,
          title: String(args.title).trim(), author: String(args.author || "").trim(),
          year: args.year != null ? args.year : null,
          pages: args.pages != null ? args.pages : null,
          coverUrl: coverUrl,
          status: args.status || "quero",
          rating: 0, review: "", currentPage: 0,
          startedAt: args.status === "lendo" ? today() : null,
          finishedAt: args.status === "lido" ? today() : null,
          shelfIds: [], sourceKey: args.sourceKey || null,
          createdAt: nowIso(), updatedAt: nowIso(),
        };
        st.books.push(book);
        return { id: book.id };
      });
    },

    updateBook: function (args) {
      return withState(function (st) {
        var book = findBook(st, args.id);
        if (book) {
          ["title", "author", "year", "pages", "status", "rating", "review",
           "currentPage", "startedAt", "finishedAt"].forEach(function (k) {
            if (args[k] !== undefined) book[k] = args[k];
          });
          book.updatedAt = nowIso();
        }
        return { ok: true };
      });
    },

    setBookCover: function (args) {
      return withState(function (st) {
        var book = findBook(st, args.id);
        if (!book) throw new Error("Livro não encontrado.");
        if (args.remove) book.coverUrl = null;
        else {
          if (!args.dataBase64) throw new Error("Escolha uma imagem para a capa.");
          book.coverUrl = imageDataUrl(args, "capa");
        }
        book.updatedAt = nowIso();
        return { ok: true, coverUrl: book.coverUrl };
      });
    },

    fetchAuthorPhoto: function (args) {
      return loadState().then(function (st) {
        var nameKey = normalizeName(args.name);
        var existing = st.authors.find(function (a) { return a.nameKey === nameKey; });
        if (existing && !args.force) {
          return { photoUrl: existing.photoUrl, source: existing.source, found: Boolean(existing.photoUrl) };
        }
        return wikipediaPhoto(args.name).then(function (url) {
          if (url) return { url: url, source: "wikipedia" };
          return openLibraryPhoto(args.name).then(function (url2) {
            return { url: url2, source: url2 ? "openlibrary" : "none" };
          });
        }).then(function (found) {
          return withState(function (st2) {
            var row = st2.authors.find(function (a) { return a.nameKey === nameKey; });
            if (row) {
              row.name = args.name;
              if (found.url) { row.photoUrl = found.url; row.source = found.source; }
              else if (args.force) { row.photoUrl = null; row.source = "none"; }
              return { photoUrl: row.photoUrl, source: row.source, found: Boolean(found.url) };
            }
            st2.authors.push({
              name: args.name, nameKey: nameKey,
              photoUrl: found.url, source: found.source,
            });
            return { photoUrl: found.url, source: found.source, found: Boolean(found.url) };
          });
        });
      });
    },

    setAuthorPhoto: function (args) {
      return withState(function (st) {
        var nameKey = normalizeName(args.name);
        var row = st.authors.find(function (a) { return a.nameKey === nameKey; });
        var photoUrl = null;
        if (!args.remove) {
          if (!args.dataBase64) throw new Error("Escolha uma imagem para a foto do autor.");
          photoUrl = imageDataUrl(args, "foto");
        }
        var source = args.remove ? "removed" : "upload";
        if (row) { row.name = args.name; row.photoUrl = photoUrl; row.source = source; }
        else st.authors.push({ name: args.name, nameKey: nameKey, photoUrl: photoUrl, source: source });
        return { ok: true, photoUrl: photoUrl };
      });
    },

    deleteBook: function (args) {
      return withState(function (st) {
        st.books = st.books.filter(function (b) { return b.id !== args.id; });
        st.lists.forEach(function (l) {
          l.bookIds = l.bookIds.filter(function (id) { return id !== args.id; });
        });
        st.profile.shelfBookIds = st.profile.shelfBookIds.filter(function (id) { return id !== args.id; });
        st.files.forEach(function (f) { if (f.bookId === args.id) f.bookId = null; });
        return { ok: true };
      });
    },

    createShelf: function (args) {
      return withState(function (st) {
        var shelf = {
          id: ++st.seq.shelf, name: String(args.name).trim(),
          color: /^#[0-9a-fA-F]{6}$/.test(args.color || "") ? args.color : "#a9bda0",
        };
        st.shelves.push(shelf);
        return { id: shelf.id };
      });
    },

    deleteShelf: function (args) {
      return withState(function (st) {
        st.shelves = st.shelves.filter(function (sh) { return sh.id !== args.id; });
        st.books.forEach(function (b) {
          b.shelfIds = b.shelfIds.filter(function (id) { return id !== args.id; });
        });
        return { ok: true };
      });
    },

    setBookShelves: function (args) {
      return withState(function (st) {
        var book = findBook(st, args.bookId);
        if (book) book.shelfIds = (args.shelfIds || []).slice();
        return { ok: true };
      });
    },

    createList: function (args) {
      return withState(function (st) {
        var list = {
          id: ++st.seq.list, name: String(args.name).trim(),
          description: String(args.description || "").trim(), bookIds: [],
          createdAt: nowIso(), updatedAt: nowIso(),
        };
        st.lists.push(list);
        return { id: list.id };
      });
    },

    updateList: function (args) {
      return withState(function (st) {
        var list = st.lists.find(function (l) { return l.id === args.id; });
        if (list) {
          list.name = String(args.name).trim();
          list.description = String(args.description || "").trim();
          list.updatedAt = nowIso();
        }
        return { ok: true };
      });
    },

    deleteList: function (args) {
      return withState(function (st) {
        st.lists = st.lists.filter(function (l) { return l.id !== args.id; });
        return { ok: true };
      });
    },

    setListBooks: function (args) {
      return withState(function (st) {
        var list = st.lists.find(function (l) { return l.id === args.listId; });
        if (list) {
          list.bookIds = Array.from(new Set(args.bookIds || []));
          list.updatedAt = nowIso();
        }
        return { ok: true };
      });
    },

    uploadFile: function (args) {
      var kind = detectKind(args.name, args.mime);
      if (!kind) return Promise.reject(new Error("Formato não suportado. Envie PDF, EPUB ou TXT."));
      var bytes = base64ToBytes(args.dataBase64);
      if (bytes.byteLength > 32 * 1024 * 1024) {
        return Promise.reject(new Error("Arquivo grande demais (máx. 32 MB)."));
      }
      var mime = kind === "pdf" ? "application/pdf"
        : kind === "epub" ? "application/epub+zip" : "text/plain; charset=utf-8";
      return withState(function (st) {
        var bookId = args.bookId || null;
        if (!bookId && args.createBook !== false) {
          var title = String(args.name).replace(/\.(pdf|epub|txt|md)$/i, "")
            .replace(/[_-]+/g, " ").trim() || String(args.name);
          var book = {
            id: ++st.seq.book, title: title, author: "", year: null, pages: null,
            coverUrl: null, status: "lendo", rating: 0, review: "", currentPage: 0,
            startedAt: today(), finishedAt: null, shelfIds: [], sourceKey: null,
            createdAt: nowIso(), updatedAt: nowIso(),
          };
          st.books.push(book);
          bookId = book.id;
        }
        var file = {
          id: ++st.seq.file, bookId: bookId, name: String(args.name).trim(),
          kind: kind, size: bytes.byteLength, progress: 0, position: "",
          lastOpenedAt: null, createdAt: nowIso(),
        };
        st.files.push(file);
        return blobPut("file:" + file.id, new Blob([bytes], { type: mime }))
          .then(function () { return { fileId: file.id, bookId: bookId, kind: kind }; });
      });
    },

    openFile: function (args) {
      return withState(function (st) {
        var file = st.files.find(function (f) { return f.id === args.id; });
        if (!file) throw new Error("Arquivo não encontrado.");
        file.lastOpenedAt = nowIso();
        if (file.bookId) {
          var book = findBook(st, file.bookId);
          if (book) book.updatedAt = nowIso();
        }
        return blobGet("file:" + file.id).then(function (blob) {
          if (!blob) throw new Error("Arquivo não encontrado.");
          return {
            url: URL.createObjectURL(blob), kind: file.kind, name: file.name,
            progress: file.progress, position: file.position,
          };
        });
      });
    },

    saveProgress: function (args) {
      return withState(function (st) {
        var file = st.files.find(function (f) { return f.id === args.fileId; });
        if (file) {
          file.progress = args.progress;
          file.position = args.position;
          file.lastOpenedAt = nowIso();
        }
        return { ok: true };
      });
    },

    deleteFile: function (args) {
      return withState(function (st) {
        st.files = st.files.filter(function (f) { return f.id !== args.id; });
        st.bookmarks = st.bookmarks.filter(function (m) { return m.fileId !== args.id; });
        return blobDel("file:" + args.id).then(function () { return { ok: true }; });
      });
    },

    addBookmark: function (args) {
      return withState(function (st) {
        var mark = {
          id: ++st.seq.bookmark, fileId: args.fileId,
          label: String(args.label || "").trim(), position: args.position,
          progress: args.progress, createdAt: nowIso(),
        };
        st.bookmarks.push(mark);
        return { id: mark.id };
      });
    },

    deleteBookmark: function (args) {
      return withState(function (st) {
        st.bookmarks = st.bookmarks.filter(function (m) { return m.id !== args.id; });
        return { ok: true };
      });
    },

    updateProfile: function (args) {
      return withState(function (st) {
        st.profile.displayName = String(args.displayName || "").trim();
        st.profile.username = String(args.username || "").trim();
        return { ok: true };
      });
    },

    setProfileAvatar: function (args) {
      return withState(function (st) {
        if (args.remove) st.profile.avatarUrl = null;
        else {
          if (!args.dataBase64) throw new Error("Escolha uma imagem para o perfil.");
          st.profile.avatarUrl = imageDataUrl(args, "imagem");
        }
        return { ok: true, avatarUrl: st.profile.avatarUrl };
      });
    },

    setProfileShelf: function (args) {
      return withState(function (st) {
        st.profile.shelfBookIds = Array.from(new Set(args.bookIds || []));
        return { ok: true };
      });
    },

    markReadingDay: function (args) {
      return withState(function (st) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(args.day) && st.readingDays.indexOf(args.day) < 0) {
          st.readingDays.push(args.day);
        }
        return { ok: true };
      });
    },

    updateGoals: function (args) {
      return withState(function (st) {
        var annual = args.annualGoalBooks == null ? null : args.annualGoalBooks;
        var weekly = args.weeklyGoalDays == null ? null : args.weeklyGoalDays;
        if (annual !== null && validGoal(annual, 1000) === null) {
          throw new Error("A meta do ano precisa ser de 1 a 1000 livros.");
        }
        if (weekly !== null && validGoal(weekly, 7) === null) {
          throw new Error("A meta da semana precisa ser de 1 a 7 dias.");
        }
        st.profile.annualGoalBooks = annual;
        st.profile.weeklyGoalDays = weekly;
        return { ok: true };
      });
    },

    addFriend: function (args) {
      return withState(function (st) {
        var friend = {
          id: ++st.seq.friend, name: String(args.name).trim(),
          username: String(args.username || "").trim(),
          avatarUrl: args.dataBase64 && !args.remove ? imageDataUrl(args, "imagem") : null,
          books: [],
        };
        st.friends.push(friend);
        return { id: friend.id };
      });
    },

    updateFriend: function (args) {
      return withState(function (st) {
        var friend = st.friends.find(function (f) { return f.id === args.id; });
        if (!friend) throw new Error("Amigo não encontrado.");
        friend.name = String(args.name).trim();
        friend.username = String(args.username || "").trim();
        if (args.remove) friend.avatarUrl = null;
        else if (args.dataBase64) friend.avatarUrl = imageDataUrl(args, "imagem");
        return { ok: true };
      });
    },

    deleteFriend: function (args) {
      return withState(function (st) {
        st.friends = st.friends.filter(function (f) { return f.id !== args.id; });
        return { ok: true };
      });
    },

    addFriendBook: function (args) {
      return withState(function (st) {
        var friend = st.friends.find(function (f) { return f.id === args.friendId; });
        if (!friend) throw new Error("Amigo não encontrado.");
        var book = {
          id: ++st.seq.friendBook, title: String(args.title).trim(),
          author: String(args.author || "").trim(),
          status: args.status || "quero", rating: args.rating || 0,
          coverUrl: args.dataBase64 && !args.remove ? imageDataUrl(args, "imagem") : null,
        };
        friend.books.push(book);
        return { id: book.id };
      });
    },

    updateFriendBook: function (args) {
      return withState(function (st) {
        st.friends.forEach(function (f) {
          var book = f.books.find(function (b) { return b.id === args.id; });
          if (book) {
            if (args.status !== undefined) book.status = args.status;
            if (args.rating !== undefined) book.rating = args.rating;
          }
        });
        return { ok: true };
      });
    },

    deleteFriendBook: function (args) {
      return withState(function (st) {
        st.friends.forEach(function (f) {
          f.books = f.books.filter(function (b) { return b.id !== args.id; });
        });
        return { ok: true };
      });
    },

    importFriendBooks: function (args) {
      return withState(function (st) {
        var friend = st.friends.find(function (f) { return f.id === args.friendId; });
        if (!friend) throw new Error("Amigo não encontrado.");
        var seen = new Set(friend.books.map(function (b) {
          return normalizeName(b.title) + "|" + normalizeName(b.author);
        }));
        var added = 0, skipped = 0;
        (args.books || []).forEach(function (b) {
          var key = normalizeName(b.title) + "|" + normalizeName(b.author || "");
          if (seen.has(key)) { skipped++; return; }
          seen.add(key);
          friend.books.push({
            id: ++st.seq.friendBook, title: String(b.title).trim(),
            author: String(b.author || "").trim(),
            status: b.status || "quero", rating: b.rating || 0, coverUrl: null,
          });
          added++;
        });
        return { added: added, skipped: skipped };
      });
    },

    exportLibrary: function () {
      return withState(function (st) {
        var shelfName = new Map(st.shelves.map(function (sh) { return [sh.id, sh.name]; }));
        var bookTitle = new Map(st.books.map(function (b) { return [b.id, b.title]; }));
        var fileName = new Map(st.files.map(function (f) { return [f.id, f.name]; }));
        var payload = {
          app: "biblioteca", version: 1, exportedAt: nowIso(),
          shelves: st.shelves.map(function (sh) { return { name: sh.name, color: sh.color }; }),
          lists: st.lists.map(function (l) {
            return {
              name: l.name, description: l.description,
              bookTitles: l.bookIds.map(function (id) { return bookTitle.get(id); }).filter(Boolean),
            };
          }),
          books: st.books.map(function (b) {
            return {
              title: b.title, author: b.author, year: b.year, pages: b.pages,
              status: b.status, rating: b.rating, review: b.review,
              currentPage: b.currentPage, startedAt: b.startedAt, finishedAt: b.finishedAt,
              shelves: b.shelfIds.map(function (id) { return shelfName.get(id); }).filter(Boolean),
            };
          }),
          files: st.files.map(function (f) {
            return {
              name: f.name, kind: f.kind, size: f.size, progress: f.progress,
              position: f.position,
              bookTitle: f.bookId ? (bookTitle.get(f.bookId) || null) : null,
            };
          }),
          bookmarks: st.bookmarks.map(function (m) {
            return {
              fileName: fileName.get(m.fileId) || "", label: m.label,
              position: m.position, progress: m.progress,
            };
          }),
          profile: {
            displayName: st.profile.displayName, username: st.profile.username,
            annualGoalBooks: validGoal(st.profile.annualGoalBooks, 1000),
            weeklyGoalDays: validGoal(st.profile.weeklyGoalDays, 7),
            shelfBookTitles: st.profile.shelfBookIds
              .map(function (id) { return bookTitle.get(id); }).filter(Boolean),
          },
          friends: st.friends.map(function (f) {
            return {
              name: f.name, username: f.username,
              books: f.books.map(function (b) {
                return { title: b.title, author: b.author, status: b.status, rating: b.rating };
              }),
            };
          }),
          readingDays: st.readingDays.slice(),
        };
        return {
          json: JSON.stringify(payload, null, 2),
          filename: "biblioteca-backup-" + today() + ".json",
        };
      });
    },

    importLibrary: function (args) {
      return withState(function (st) {
        if (args.mode === "replace") {
          st.books = []; st.shelves = []; st.lists = []; st.friends = [];
          st.readingDays = []; st.profile.shelfBookIds = [];
          st.files.forEach(function (f) { f.bookId = null; });
        }
        var shelfIdByName = new Map(st.shelves.map(function (sh) {
          return [sh.name.toLowerCase(), sh.id];
        }));
        var shelvesAdded = 0;
        (args.shelves || []).forEach(function (sh) {
          if (shelfIdByName.has(sh.name.toLowerCase())) return;
          var row = { id: ++st.seq.shelf, name: sh.name, color: sh.color || "#a9bda0" };
          st.shelves.push(row);
          shelfIdByName.set(sh.name.toLowerCase(), row.id);
          shelvesAdded++;
        });
        var bookKey = function (t, a) { return t.toLowerCase() + "|" + a.toLowerCase(); };
        var seen = new Set(st.books.map(function (b) { return bookKey(b.title, b.author); }));
        var bookIdByTitle = new Map(st.books.map(function (b) { return [b.title.toLowerCase(), b.id]; }));
        var booksAdded = 0, booksSkipped = 0;
        (args.books || []).forEach(function (b) {
          var key = bookKey(b.title, b.author || "");
          if (seen.has(key)) { booksSkipped++; return; }
          seen.add(key);
          var book = {
            id: ++st.seq.book, title: b.title, author: b.author || "",
            year: b.year != null ? b.year : null, pages: b.pages != null ? b.pages : null,
            coverUrl: null, status: b.status || "quero", rating: b.rating || 0,
            review: b.review || "", currentPage: b.currentPage || 0,
            startedAt: b.startedAt || null, finishedAt: b.finishedAt || null,
            shelfIds: (b.shelves || [])
              .map(function (n) { return shelfIdByName.get(String(n).toLowerCase()); })
              .filter(function (id) { return typeof id === "number"; }),
            sourceKey: null, createdAt: nowIso(), updatedAt: nowIso(),
          };
          st.books.push(book);
          booksAdded++;
          bookIdByTitle.set(b.title.toLowerCase(), book.id);
        });
        var listNames = new Set(st.lists.map(function (l) { return l.name.toLowerCase(); }));
        (args.lists || []).forEach(function (l) {
          if (listNames.has(l.name.toLowerCase())) return;
          st.lists.push({
            id: ++st.seq.list, name: l.name, description: l.description || "",
            bookIds: Array.from(new Set((l.bookTitles || [])
              .map(function (t) { return bookIdByTitle.get(String(t).toLowerCase()); })
              .filter(function (id) { return typeof id === "number"; }))),
            createdAt: nowIso(), updatedAt: nowIso(),
          });
        });
        var fileByName = new Map(st.files.map(function (f) { return [f.name.toLowerCase(), f]; }));
        var progressRestored = 0;
        (args.files || []).forEach(function (f) {
          var existing = fileByName.get(String(f.name).toLowerCase());
          if (!existing) return;
          existing.progress = f.progress || 0;
          existing.position = f.position || "";
          if (f.bookTitle) {
            existing.bookId = bookIdByTitle.get(String(f.bookTitle).toLowerCase()) || existing.bookId;
          }
          progressRestored++;
        });
        var markKey = new Set(st.bookmarks.map(function (m) {
          return m.fileId + "|" + m.label + "|" + m.position;
        }));
        (args.bookmarks || []).forEach(function (m) {
          var file = fileByName.get(String(m.fileName).toLowerCase());
          if (!file || markKey.has(file.id + "|" + m.label + "|" + m.position)) return;
          st.bookmarks.push({
            id: ++st.seq.bookmark, fileId: file.id, label: m.label || "",
            position: m.position || "", progress: m.progress || 0, createdAt: nowIso(),
          });
        });
        if (args.profile) {
          if (args.mode === "replace" || !st.profile.displayName) {
            st.profile.displayName = args.profile.displayName || "";
          }
          if (args.mode === "replace" || !st.profile.username) {
            st.profile.username = args.profile.username || "";
          }
          /* Metas do backup: substituir sempre; mesclar só preenche
             a meta que ainda estiver vazia (igual ao servidor). */
          if (args.mode === "replace" || st.profile.annualGoalBooks == null) {
            st.profile.annualGoalBooks = validGoal(args.profile.annualGoalBooks, 1000);
          }
          if (args.mode === "replace" || st.profile.weeklyGoalDays == null) {
            st.profile.weeklyGoalDays = validGoal(args.profile.weeklyGoalDays, 7);
          }
          var shelfIds = Array.from(new Set((args.profile.shelfBookTitles || [])
            .map(function (t) { return bookIdByTitle.get(String(t).toLowerCase()); })
            .filter(function (id) { return typeof id === "number"; })));
          if (shelfIds.length && (args.mode === "replace" || !st.profile.shelfBookIds.length)) {
            st.profile.shelfBookIds = shelfIds;
          }
        }
        var friendKey = function (name, username) {
          return username ? "@" + username.toLowerCase() : normalizeName(name);
        };
        var friendByKey = new Map(st.friends.map(function (f) {
          return [friendKey(f.name, f.username), f];
        }));
        (args.friends || []).forEach(function (f) {
          var friend = friendByKey.get(friendKey(f.name, f.username || ""));
          if (!friend) {
            friend = {
              id: ++st.seq.friend, name: f.name, username: f.username || "",
              avatarUrl: null, books: [],
            };
            st.friends.push(friend);
            friendByKey.set(friendKey(f.name, f.username || ""), friend);
          }
          var seenBooks = new Set(friend.books.map(function (b) {
            return normalizeName(b.title) + "|" + normalizeName(b.author);
          }));
          (f.books || []).forEach(function (b) {
            var key = normalizeName(b.title) + "|" + normalizeName(b.author || "");
            if (seenBooks.has(key)) return;
            seenBooks.add(key);
            friend.books.push({
              id: ++st.seq.friendBook, title: b.title, author: b.author || "",
              status: b.status || "quero", rating: b.rating || 0, coverUrl: null,
            });
          });
        });
        (args.readingDays || []).forEach(function (day) {
          if (st.readingDays.indexOf(day) < 0) st.readingDays.push(day);
        });
        return {
          booksAdded: booksAdded, booksSkipped: booksSkipped,
          shelvesAdded: shelvesAdded, progressRestored: progressRestored,
        };
      });
    },
  };

  /* ---------- interceptação do fetch do cliente ---------- */
  function jsonResponse(obj, status) {
    return new Response(JSON.stringify(obj), {
      status: status || 200,
      headers: { "content-type": "application/json" },
    });
  }
  window.fetch = function (input, init) {
    var url;
    try {
      url = new URL(typeof input === "string" ? input : input.url, window.location.href);
    } catch (e) {
      return nativeFetch(input, init);
    }
    if (url.origin === window.location.origin && url.pathname.endsWith("/actions")) {
      var body = {};
      try { body = JSON.parse((init && init.body) || "{}"); } catch (e) { /* corpo inválido */ }
      var fn = actions[body.action];
      if (!fn) return Promise.resolve(jsonResponse({ error: "Ação desconhecida." }, 400));
      return Promise.resolve()
        .then(function () { return fn(body.args || {}); })
        .then(function (data) { return jsonResponse({ data: data }); })
        .catch(function (err) {
          return jsonResponse({ error: err && err.message ? err.message : "Algo deu errado." }, 400);
        });
    }
    if (url.origin === window.location.origin && url.pathname.indexOf("/_viewer") >= 0) {
      return Promise.resolve(jsonResponse({
        ok: true,
        result: {
          you: { owner: true, name: null },
          host: null, present: [], cursor: 0, changes: [],
        },
      }));
    }
    return nativeFetch(input, init);
  };

  /* ---------- pontes com o Android (só existem no APK) ---------- */
  var native = window.BibliotecaNative || null;

  /* Exportar backup: o cliente clica num <a download> com blob:;
     no WebView isso não baixa — guardamos em Downloads pelo nativo. */
  if (native && native.saveDownload) {
    document.addEventListener("click", function (ev) {
      var a = ev.target && ev.target.closest ? ev.target.closest("a[download]") : null;
      if (!a || !a.href || a.href.indexOf("blob:") !== 0) return;
      ev.preventDefault();
      var name = a.getAttribute("download") || "biblioteca-backup.json";
      nativeFetch(a.href).then(function (r) { return r.text(); }).then(function (text) {
        native.saveDownload(name, text);
      }).catch(function () {});
    }, true);
  }

  /* Copiar chave Pix: clipboard do WebView nem sempre responde. */
  if (native && native.copyText && navigator.clipboard && navigator.clipboard.writeText) {
    var writeText = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = function (text) {
      return writeText(text).catch(function () { native.copyText(String(text)); });
    };
  }

  /* Botão voltar do Android: fecha a folha aberta, sai do leitor,
     e só na raiz deixa o app fechar. */
  window.__bibliotecaBack = function () {
    var dialogs = document.querySelectorAll('[role="dialog"]');
    if (dialogs.length) {
      var top = dialogs[dialogs.length - 1];
      var close = top.querySelector('button[aria-label="Fechar"]') ||
        top.querySelector('button[aria-label^="Fechar "]');
      if (close) { close.click(); return true; }
    }
    var back = document.querySelector('button[aria-label="Voltar para a biblioteca"]');
    if (back) { back.click(); return true; }
    return false;
  };
})();
