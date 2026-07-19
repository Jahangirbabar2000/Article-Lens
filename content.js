(() => {
  const LEARNING_WPM = 150;
  const WORDS_PER_PAGE = 500;
  const WIDGET_ID = "article-lens-widget";
  const SKIP_SELECTOR =
    "nav, header, footer, aside, script, style, noscript, svg, [aria-hidden='true']";

  const CUTOFF_PATTERNS = [
    /^mark as read$/i,
    /^how would you rate the quality of this article\??$/i,
    /^next:\s+/i,
  ];

  let lastUrl = location.href;
  let lastSignature = "";
  let observer = null;
  let refreshTimer = null;
  // In-memory only — refresh / new navigation brings the widget back
  let dismissed = false;
  /** @type {{ root: Element, startEl: Element, cutoff: Element, words: number } | null} */
  let articleRange = null;
  let progressRaf = null;
  let scrollListening = false;
  /** @type {Element | Document | Window | null} */
  let boundScrollTarget = null;

  // Clear older session-based dismiss so a reload after updating the extension recovers
  try {
    sessionStorage.removeItem("article-lens-dismissed");
  } catch {
    /* ignore */
  }

  function scheduleRefresh(delay = 120) {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      refresh();
    }, delay);
  }

  function isDismissed() {
    return dismissed;
  }

  function setDismissed() {
    dismissed = true;
  }

  function normalizeSpace(text) {
    return text.replace(/\s+/g, " ").trim();
  }

  function countWords(text) {
    const matches = text.match(/\b[\w']+\b/g);
    return matches ? matches.length : 0;
  }

  function formatWordCount(n) {
    return roundWords(n).toLocaleString("en-US");
  }

  function roundWords(n) {
    if (n <= 0) return 0;
    return Math.round(n / 50) * 50;
  }

  function formatDuration(words, suffix) {
    const w = roundWords(words);
    if (w <= 0) return `~0 min ${suffix}`;
    const minutes = Math.max(1, Math.round(w / LEARNING_WPM));
    return `~${minutes} min ${suffix}`;
  }

  function formatReadTime(words) {
    return formatDuration(words, "read");
  }

  function formatTimeLeft(words) {
    return formatDuration(words, "left");
  }

  function roundPages(words) {
    const pages = roundWords(words) / WORDS_PER_PAGE;
    return Math.round(pages * 2) / 2;
  }

  function formatPageNumber(words) {
    const pages = roundPages(words);
    return Number.isInteger(pages) ? String(pages) : pages.toFixed(1);
  }

  function formatPages(words) {
    return `${formatPageNumber(words)} pages`;
  }

  function textLooksLikeCutoff(text) {
    const t = normalizeSpace(text);
    if (!t) return false;
    return CUTOFF_PATTERNS.some((re) => re.test(t));
  }

  function findCutoffElement() {
    const candidates = document.querySelectorAll(
      "button, a, p, span, div, h1, h2, h3, h4, li, label"
    );
    let markAsRead = null;
    let rateQuality = null;
    let nextLink = null;

    for (const el of candidates) {
      if (!(el instanceof HTMLElement)) continue;
      if (el.closest(`#${WIDGET_ID}`)) continue;

      // Prefer direct text; fall back to full text for short controls (icon + label)
      const direct = normalizeSpace(
        Array.from(el.childNodes)
          .filter((n) => n.nodeType === Node.TEXT_NODE)
          .map((n) => n.textContent || "")
          .join(" ")
      );
      const full = normalizeSpace(el.textContent || "");
      const ownText =
        direct ||
        (el.children.length === 0 ? full : "") ||
        (full.length > 0 && full.length <= 80 ? full : "");

      if (!ownText || ownText.length > 120) continue;
      if (!textLooksLikeCutoff(ownText)) continue;

      if (/^mark as read$/i.test(ownText) && !markAsRead) {
        markAsRead = el;
      } else if (/^how would you rate the quality of this article\??$/i.test(ownText) && !rateQuality) {
        rateQuality = el;
      } else if (/^next:\s+/i.test(ownText) && !nextLink) {
        nextLink = el;
      }
    }

    return markAsRead || rateQuality || nextLink;
  }

  function getArticleRoot(cutoff) {
    const main =
      document.querySelector("main") ||
      document.querySelector("[role='main']") ||
      document.querySelector("article");

    if (main && main.contains(cutoff)) return main;

    let node = cutoff.parentElement;
    let best = cutoff.parentElement;
    while (node && node !== document.body) {
      best = node;
      if (node.matches("main, article, [role='main']")) return node;
      node = node.parentElement;
    }
    return best || document.body;
  }

  function shouldSkip(node) {
    if (!(node instanceof Element)) return false;
    if (node.id === WIDGET_ID || node.closest(`#${WIDGET_ID}`)) return true;
    if (node.matches(SKIP_SELECTOR) || node.closest(SKIP_SELECTOR)) return true;

    const label = normalizeSpace(node.getAttribute("aria-label") || "");
    const heading = normalizeSpace(node.textContent || "").slice(0, 40);
    if (/^on this page$/i.test(heading) || /table of contents/i.test(label)) {
      return true;
    }
    return false;
  }

  function collectTextBeforeCutoff(root, cutoff) {
    const parts = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (shouldSkip(parent)) return NodeFilter.FILTER_REJECT;
        if (cutoff.contains(node)) return NodeFilter.FILTER_REJECT;

        // Only include nodes that appear before the cutoff in document order
        const position = cutoff.compareDocumentPosition(node);
        if (position & Node.DOCUMENT_POSITION_FOLLOWING) {
          return NodeFilter.FILTER_REJECT;
        }
        if (position & Node.DOCUMENT_POSITION_CONTAINED_BY) {
          return NodeFilter.FILTER_REJECT;
        }

        const text = node.textContent || "";
        if (!text.trim()) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    let current;
    while ((current = walker.nextNode())) {
      // Extra guard: stop if we've reached or passed cutoff
      if (cutoff.compareDocumentPosition(current) & Node.DOCUMENT_POSITION_PRECEDING) {
        // current precedes cutoff — good
        parts.push(current.textContent || "");
      } else {
        break;
      }
    }

    return normalizeSpace(parts.join(" "));
  }

  function findArticleStart(root, cutoff) {
    const headings = root.querySelectorAll("h1, h2");
    for (const h of headings) {
      if (shouldSkip(h)) continue;
      if (cutoff.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_FOLLOWING) {
        continue; // heading is after cutoff
      }
      if (cutoff.contains(h)) continue;
      return h;
    }
    // Fall back to first block of text before cutoff
    const blocks = root.querySelectorAll("p, h1, h2, h3, li");
    for (const el of blocks) {
      if (shouldSkip(el)) continue;
      if (cutoff.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) continue;
      if (cutoff.contains(el)) continue;
      if (normalizeSpace(el.textContent || "").length > 20) return el;
    }
    return root;
  }

  function getScrollParent(el) {
    let node = el.parentElement;
    while (node && node !== document.body && node !== document.documentElement) {
      const style = window.getComputedStyle(node);
      const oy = style.overflowY;
      if ((oy === "auto" || oy === "scroll" || oy === "overlay") && node.scrollHeight > node.clientHeight + 8) {
        return node;
      }
      node = node.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }

  /**
   * Viewport-relative progress from article title → cutoff.
   * Uses moving content nodes (not a fixed `main` shell).
   */
  function computeScrollProgress(startEl, cutoff) {
    const startTop = startEl.getBoundingClientRect().top;
    const endTop = cutoff.getBoundingClientRect().top;
    const vh = window.innerHeight;

    // Reached the end section once cutoff is on screen
    if (endTop <= vh * 0.85) return 1;
    // Still above the article
    if (startTop >= vh * 0.35) return 0;

    const articleHeight = endTop - startTop;
    if (articleHeight <= 1) return 1;

    // How far the article has moved past the top of the viewport
    const scrolledInto = Math.max(0, -startTop);
    // Finish a bit before the cutoff has to hit the very top
    const scrollable = Math.max(1, articleHeight - vh * 0.55);
    return Math.min(1, Math.max(0, scrolledInto / scrollable));
  }

  function formatPagesShort(words) {
    return formatPageNumber(words);
  }

  function updateProgressUI() {
    const widget = document.getElementById(WIDGET_ID);
    if (!widget || widget.hidden || !articleRange) return;

    const { startEl, cutoff, words } = articleRange;
    if (!document.contains(startEl) || !document.contains(cutoff)) return;

    const progress = computeScrollProgress(startEl, cutoff);
    const pct = Math.round(progress * 100);
    const wordsDone = Math.min(words, Math.round(words * progress));
    const wordsLeft = Math.max(0, words - wordsDone);
    const pagesDone = formatPagesShort(wordsDone);
    const pagesLeft = formatPagesShort(wordsLeft);

    const fill = widget.querySelector(".al-progress-fill");
    const label = widget.querySelector(".al-progress-label");
    const tip = widget.querySelector(".al-progress-tip");
    if (fill) fill.style.width = `${pct}%`;
    if (label) label.textContent = `${pct}%`;
    const timeLeft = formatTimeLeft(wordsLeft);
    if (tip) {
      tip.textContent =
        `${formatWordCount(wordsDone)} words done · ${formatWordCount(wordsLeft)} left\n` +
        `${pagesDone} pages done · ${pagesLeft} left\n` +
        `${timeLeft}`;
    }
    const bar = widget.querySelector(".al-progress");
    if (bar) {
      bar.setAttribute("aria-valuenow", String(pct));
      bar.setAttribute(
        "aria-valuetext",
        `${pct}% — ${formatWordCount(wordsLeft)} words left, ${timeLeft}`
      );
    }
  }

  function scheduleProgressUpdate() {
    if (progressRaf) return;
    progressRaf = requestAnimationFrame(() => {
      progressRaf = null;
      updateProgressUI();
    });
  }

  function bindScrollTarget(el) {
    const target = getScrollParent(el);
    if (boundScrollTarget === target && scrollListening) return;

    if (boundScrollTarget && boundScrollTarget !== window) {
      boundScrollTarget.removeEventListener("scroll", scheduleProgressUpdate);
    }

    boundScrollTarget = target;
    const isDocScroll =
      target === document ||
      target === document.documentElement ||
      target === document.body ||
      target === document.scrollingElement;

    if (isDocScroll) {
      window.addEventListener("scroll", scheduleProgressUpdate, { passive: true });
      boundScrollTarget = window;
    } else {
      target.addEventListener("scroll", scheduleProgressUpdate, { passive: true });
      window.addEventListener("scroll", scheduleProgressUpdate, { passive: true });
    }

    if (!scrollListening) {
      window.addEventListener("resize", scheduleProgressUpdate, { passive: true });
      scrollListening = true;
    }
  }

  function computeMetrics() {
    const cutoff = findCutoffElement();
    if (!cutoff) {
      articleRange = null;
      return null;
    }

    const root = getArticleRoot(cutoff);
    const text = collectTextBeforeCutoff(root, cutoff);
    const words = countWords(text);
    if (words < 50) {
      articleRange = null;
      return null;
    }

    const startEl = findArticleStart(root, cutoff);
    articleRange = { root, startEl, cutoff, words };
    bindScrollTarget(cutoff);

    return {
      words,
      readTime: formatReadTime(words),
      pages: formatPages(words),
      signature: `${location.pathname}|${words}|${text.slice(0, 80)}`,
    };
  }

  function ensureWidget() {
    let widget = document.getElementById(WIDGET_ID);
    if (widget) return widget;

    widget = document.createElement("aside");
    widget.id = WIDGET_ID;
    widget.setAttribute("aria-label", "Article Lens reading stats");
    widget.innerHTML = `
      <div class="al-header">
        <div class="al-title">Article Lens</div>
        <button type="button" class="al-close" aria-label="Dismiss Article Lens">&times;</button>
      </div>
      <p class="al-words"></p>
      <p class="al-meta"></p>
      <div class="al-progress" role="progressbar" aria-label="Article reading progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" tabindex="0">
        <div class="al-progress-track" aria-hidden="true">
          <div class="al-progress-fill"></div>
        </div>
        <span class="al-progress-label">0%</span>
        <div class="al-progress-tip" role="tooltip"></div>
      </div>
    `;

    widget.querySelector(".al-close").addEventListener("click", () => {
      setDismissed();
      widget.hidden = true;
    });

    document.documentElement.appendChild(widget);
    return widget;
  }

  function render(metrics) {
    if (isDismissed()) {
      const existing = document.getElementById(WIDGET_ID);
      if (existing) existing.hidden = true;
      return;
    }

    if (!metrics) {
      const existing = document.getElementById(WIDGET_ID);
      if (existing) existing.hidden = true;
      lastSignature = "";
      return;
    }

    const widget = ensureWidget();
    widget.hidden = false;

    if (metrics.signature !== lastSignature) {
      lastSignature = metrics.signature;
      widget.querySelector(".al-words").textContent = `${formatWordCount(metrics.words)} words`;
      widget.querySelector(".al-meta").textContent = `${metrics.readTime}  ·  ${metrics.pages}`;
    }

    updateProgressUI();
  }

  function refresh() {
    try {
      render(computeMetrics());
    } catch (err) {
      console.warn("[Article Lens]", err);
    }
  }

  function onUrlMaybeChanged() {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    lastSignature = "";
    dismissed = false;
    articleRange = null;
    // Give the SPA a moment to paint article content
    scheduleRefresh(300);
    setTimeout(() => scheduleRefresh(0), 1000);
  }

  function startObserving() {
    if (observer) return;
    observer = new MutationObserver((mutations) => {
      // Ignore mutations caused by our own widget
      const relevant = mutations.some((m) => {
        const t = m.target;
        if (t instanceof Element && (t.id === WIDGET_ID || t.closest(`#${WIDGET_ID}`))) {
          return false;
        }
        return true;
      });
      if (!relevant) return;
      onUrlMaybeChanged();
      scheduleRefresh();
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
  }

  // Patch history for client-side navigations
  const pushState = history.pushState;
  const replaceState = history.replaceState;
  history.pushState = function (...args) {
    const result = pushState.apply(this, args);
    onUrlMaybeChanged();
    return result;
  };
  history.replaceState = function (...args) {
    const result = replaceState.apply(this, args);
    onUrlMaybeChanged();
    return result;
  };
  window.addEventListener("popstate", onUrlMaybeChanged);

  startObserving();
  scheduleRefresh(0);
  setTimeout(() => scheduleRefresh(0), 500);
  setTimeout(() => scheduleRefresh(0), 1500);
})();
