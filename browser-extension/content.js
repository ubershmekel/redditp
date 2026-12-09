(function redditpContentScript() {
  "use strict";

  if (window.__redditpPresentation) {
    window.__redditpPresentation.toggle();
    return;
  }

  // Reloading or updating an unpacked extension creates a fresh isolated
  // JavaScript world, so the marker above is no longer visible even though an
  // older presentation can still be mounted in the page. Retire cooperating
  // versions first, then click older versions' close buttons so they restore
  // any live Reddit video they moved into their overlay.
  document.dispatchEvent(new Event("redditp:presentation-retire"));
  Array.from(
    document.querySelectorAll("#redditp-presentation.redditp"),
  ).forEach((staleRoot) => {
    const staleClose = staleRoot.querySelector(".redditp__close");
    if (staleClose && typeof staleClose.click === "function") {
      staleClose.click();
    }
    staleRoot.remove();
  });

  const SPECIFIC_POST_SELECTOR = [
    "shreddit-post",
    ".thing.link",
    ".search-result.search-result-link",
    "[data-id='search-media-post-unit']",
    "[data-testid='search-post-unit']",
    "[data-testid='post-container']",
  ].join(",");
  const POST_SELECTOR = `${SPECIFIC_POST_SELECTOR},article`;
  const FOCUSABLE_SELECTOR =
    "a[href], button:not([disabled]), input:not([disabled]), video[controls], iframe";
  const IMAGE_URL_RE = /\.(?:avif|gif|jpe?g|png|webp)(?:$|[?#])/i;
  const VIDEO_URL_RE = /\.(?:m3u8|mp4|webm)(?:$|[?#])/i;
  const MIN_EXPAND_IMAGE_LONG_EDGE = 1000;
  const MIN_EXPAND_IMAGE_SHORT_EDGE = 600;
  const SETTINGS_KEY = "redditpPresentationSettings";
  // The one embed origin that publishes a message protocol for controlling
  // its player. Every other player keeps its own sound control.
  const JS_API_EMBED_ORIGIN = "https://www.youtube.com";
  const README_URL =
    "https://github.com/ubershmekel/redditp/blob/main/browser-extension/README.md";
  const DEFAULT_SETTINGS = {
    slideDurationSeconds: 6,
    finishMediaOnce: true,
    loopShortMedia: true,
    showDetails: true,
    showArrows: true,
    showClose: true,
    showControls: true,
    sound: false,
    skipImages: false,
    skipVideos: false,
    skipText: false,
    skipGalleries: false,
    galleryFirstOnly: false,
  };
  // Changing any of these rebuilds the visible slide list from allSlides.
  const FILTER_SETTINGS = [
    "skipImages",
    "skipVideos",
    "skipText",
    "skipGalleries",
    "galleryFirstOnly",
  ];
  const VIDEO_KINDS = [
    "video",
    "native-video",
    "pending-native-video",
    "embed",
  ];
  // How far loading may go past posts the filters hide before giving up and
  // wrapping, so a filter that matches nothing cannot walk a feed forever.
  const MAX_FILTERED_PAGES = 5;
  const MAX_FILTERED_SCROLL_ATTEMPTS = 75;
  const state = {
    open: false,
    opening: false,
    // Every slide read from the page; slides is the part the filters show.
    allSlides: [],
    slides: [],
    index: 0,
    autoTimer: null,
    autoPlaying: false,
    mediaPlayback: null,
    loadingMore: false,
    advanceAfterLoad: false,
    loadRequest: 0,
    nextPageUrl: "",
    openRequest: 0,
    enrichments: new Map(),
    nativeRestores: new WeakMap(),
    oldOverflow: "",
    pointerStart: null,
    settings: Object.assign({}, DEFAULT_SETTINGS),
    settingsLoaded: false,
    settingsOpen: false,
    embedKeepsOwnSound: false,
  };

  function absoluteUrl(value) {
    if (!value || value === "#") return "";
    try {
      const url = new URL(value, location.href);
      if (url.protocol !== "http:" && url.protocol !== "https:") return "";
      return url.href;
    } catch (_error) {
      return "";
    }
  }

  function redditPageUrl(label, kind) {
    if (!label) return "";
    const prefix = kind === "user" ? "u/" : "r/";
    const name = label.startsWith(prefix) ? label.slice(prefix.length) : label;
    if (!name) return "";
    const path = kind === "user" ? "user" : "r";
    return `https://www.reddit.com/${path}/${encodeURIComponent(name)}/?redditp=1`;
  }

  function textOf(element) {
    return element
      ? (element.textContent || "").replace(/\s+/g, " ").trim()
      : "";
  }

  function bestSrcFromSet(srcset) {
    if (!srcset) return "";
    const choices = srcset.split(",").map((part) => {
      const bits = part.trim().split(/\s+/);
      const score = parseFloat(bits[1]) || 0;
      return { url: bits[0], score };
    });
    choices.sort((a, b) => b.score - a.score);
    return choices.length ? choices[0].url : "";
  }

  function trackingData(node) {
    const tracked =
      node.closest("[data-faceplate-tracking-context]") ||
      node.querySelector("[data-faceplate-tracking-context]");
    if (!tracked) return {};
    try {
      return JSON.parse(
        tracked.getAttribute("data-faceplate-tracking-context"),
      );
    } catch (_error) {
      return {};
    }
  }

  function usefulImage(image) {
    // Blurred or spoiler images are covers, not additional media slides.
    if (
      !image ||
      image.closest(
        "[aria-hidden='true'], shreddit-blurred-container [slot='blurred']",
      )
    )
      return false;
    const description =
      `${image.getAttribute("alt") || ""} ${image.className || ""}`.toLowerCase();
    if (/avatar|award|emoji|icon|snoo/.test(description)) return false;
    const width =
      Number(image.getAttribute("width")) || image.naturalWidth || 0;
    const height =
      Number(image.getAttribute("height")) || image.naturalHeight || 0;
    return !(width && height && width <= 96 && height <= 96);
  }

  function imageUrl(image) {
    const raw =
      bestSrcFromSet(image.getAttribute("srcset")) ||
      bestSrcFromSet(image.getAttribute("data-lazy-srcset")) ||
      image.currentSrc ||
      image.getAttribute("src") ||
      image.getAttribute("data-lazy-src");
    if (!raw || raw.startsWith("data:") || raw.startsWith("blob:")) return "";
    return absoluteUrl(raw.replace(/&amp;/g, "&"));
  }

  function isBlurredImageUrl(url) {
    try {
      const parsed = new URL(url);
      return (
        /(^|\.)redd\.it$/i.test(parsed.hostname) &&
        Number(parsed.searchParams.get("blur")) > 0
      );
    } catch (_error) {
      return false;
    }
  }

  function firstHref(node, selectors) {
    for (const selector of selectors) {
      const link = node.querySelector(selector);
      if (link) {
        const href = absoluteUrl(link.getAttribute("href") || link.href);
        if (href) return href;
      }
    }
    return "";
  }

  function commentsUrl(node) {
    const permalink =
      node.getAttribute("permalink") || node.getAttribute("data-permalink");
    return (
      absoluteUrl(permalink) ||
      firstHref(node, [
        "a[data-click-id='comments']",
        "a.comments",
        "a[href*='/comments/']",
      ])
    );
  }

  function postTitle(node) {
    const attributeTitle = node.getAttribute("post-title");
    if (attributeTitle) return attributeTitle.trim();
    const trackedTitle = trackingData(node).post?.title;
    if (trackedTitle) return trackedTitle.trim();
    return (
      textOf(node.querySelector("[slot='title']")) ||
      textOf(node.querySelector("a.title")) ||
      textOf(node.querySelector("a.search-title")) ||
      textOf(node.querySelector("h1, h2, h3")) ||
      textOf(
        node.querySelector(
          "a[href*='/comments/']:not([aria-label*='thumbnail']):not([aria-label='media poster'])",
        ),
      ) ||
      "Reddit post"
    );
  }

  // innerText only lays out paragraphs for rendered elements. A post fetched
  // with DOMParser is never rendered, so mark the block breaks by hand.
  function readableText(element) {
    if (element.isConnected && element.ownerDocument === document) {
      return element.innerText || element.textContent || "";
    }
    const copy = element.cloneNode(true);
    copy.querySelectorAll("br").forEach((br) => br.replaceWith("\n"));
    copy.querySelectorAll("li, tr").forEach((block) => block.append("\n"));
    copy
      .querySelectorAll("p, h1, h2, h3, h4, h5, h6, blockquote, pre")
      .forEach((block) => block.append("\n\n"));
    return copy.textContent || "";
  }

  function postBodyText(node) {
    const body = node.querySelector(
      "[slot='text-body'] .md, .usertext-body .md, [data-click-id='text'] .md, [data-post-click-location='text-body']",
    );
    if (!body) return "";
    return readableText(body)
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.trim())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function postAuthor(node) {
    const value =
      node.getAttribute("author") || node.getAttribute("data-author");
    if (value) return value.startsWith("u/") ? value : `u/${value}`;
    const author = textOf(node.querySelector("a.author, a[href*='/user/']"));
    return author ? (author.startsWith("u/") ? author : `u/${author}`) : "";
  }

  function postCommunity(node) {
    const value =
      node.getAttribute("subreddit-prefixed-name") ||
      node.getAttribute("data-subreddit-prefixed") ||
      node.getAttribute("data-subreddit");
    if (value) return value.startsWith("r/") ? value : `r/${value}`;
    const trackedCommunity = trackingData(node).subreddit?.name;
    if (trackedCommunity) return `r/${trackedCommunity}`;
    const explicitCommunity = textOf(
      node.querySelector("a.subreddit, a.search-subreddit-link"),
    );
    if (explicitCommunity.startsWith("r/")) return explicitCommunity;
    const community = textOf(
      node.querySelector("a[href^='/r/'], a[href*='reddit.com/r/']"),
    );
    return community.startsWith("r/") ? community : "";
  }

  function isVideoUrl(url) {
    if (VIDEO_URL_RE.test(url)) return true;
    try {
      return new URL(url).searchParams.get("format") === "mp4";
    } catch (_error) {
      return false;
    }
  }

  // Safari and Android browsers play HLS in a plain <video>. Most desktop
  // browsers need a script player for it.
  let hlsSupport = null;
  function canPlayHls() {
    if (hlsSupport === null) {
      hlsSupport = Boolean(
        document
          .createElement("video")
          .canPlayType("application/vnd.apple.mpegurl"),
      );
    }
    return hlsSupport;
  }

  function canonicalMediaKey(url) {
    try {
      const parsed = new URL(url);
      return `${parsed.hostname}${parsed.pathname}`.toLowerCase();
    } catch (_error) {
      return url;
    }
  }

  function externalMedia(sourceUrl) {
    let parsed;
    try {
      parsed = new URL(sourceUrl);
    } catch (_error) {
      return null;
    }
    const hostname = parsed.hostname.replace(/^www\./, "").toLowerCase();
    if (hostname === "imgur.com" || hostname === "i.imgur.com") {
      const match = parsed.pathname.match(
        /(?:\/gallery|\/a)?\/([\w]+)(?:\.(\w+))?$/i,
      );
      if (!match || /\/gallery\/|\/a\//.test(parsed.pathname)) return null;
      const extension = (match[2] || "").toLowerCase();
      if (extension === "gifv" || extension === "gif") {
        return { kind: "video", url: `https://i.imgur.com/${match[1]}.mp4` };
      }
      return {
        kind: "image",
        url: `https://i.imgur.com/${match[1]}.${extension || "jpg"}`,
      };
    }
    if (
      hostname === "youtu.be" ||
      hostname === "youtube.com" ||
      hostname.endsWith(".youtube.com") ||
      hostname === "youtube-nocookie.com" ||
      hostname.endsWith(".youtube-nocookie.com")
    ) {
      const pathId = parsed.pathname.match(
        /^\/(?:embed|shorts|live)\/([\w-]+)/i,
      );
      const id =
        hostname === "youtu.be"
          ? parsed.pathname.split("/").filter(Boolean)[0]
          : parsed.searchParams.get("v") || pathId?.[1];
      if (id && /^[\w-]+$/.test(id)) {
        const embedParams = new URLSearchParams();
        const start = youtubeStartSeconds(
          parsed.searchParams.get("start") || parsed.searchParams.get("t"),
        );
        if (start) embedParams.set("start", String(start));
        if (parsed.searchParams.get("list")) {
          embedParams.set("list", parsed.searchParams.get("list"));
        }
        // Asking for the player's message protocol is what lets the sound
        // toggle reach this frame later without any extra browser access.
        embedParams.set("enablejsapi", "1");
        const query = embedParams.toString();
        return {
          kind: "embed",
          url: `https://www.youtube.com/embed/${id}${query ? `?${query}` : ""}`,
        };
      }
    }
    // Several video hosts linked from Reddit publish a watch page at
    // /watch/<id> and the matching player frame at /ifr/<id> on the same
    // origin. Follow that convention instead of naming individual sites.
    const framed = parsed.pathname.match(/^\/(?:watch|ifr)\/([\w-]+)\/?$/i);
    if (framed) {
      return { kind: "embed", url: `${parsed.origin}/ifr/${framed[1]}` };
    }
    return null;
  }

  // A slide is meant to start playing on its own, and to start silent unless
  // the viewer asked for sound. Both have to be requested in the URL, because
  // the frame cannot be scripted before it exists. Hosts spell the mute
  // request differently and ignore parameters they do not recognise, so send
  // the common variants. Players that ignore the lot keep their own control.
  function embedUrl(url, muted) {
    try {
      const parsed = new URL(url);
      parsed.searchParams.set("autoplay", "1");
      if (muted) {
        parsed.searchParams.set("muted", "1");
        parsed.searchParams.set("mute", "1");
        parsed.searchParams.set("sound", "false");
      } else {
        // Some players default to muted and expose the inverse setting rather
        // than a mute parameter. Unknown parameters are ignored by hosts that
        // use their own controls.
        parsed.searchParams.set("sound", "true");
      }
      return parsed.toString();
    } catch (_error) {
      return url;
    }
  }

  function youtubeStartSeconds(value) {
    if (!value) return 0;
    if (/^\d+$/.test(value)) return Number(value);
    const match = String(value).match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i);
    if (!match) return 0;
    return (
      (Number(match[1]) || 0) * 3600 +
      (Number(match[2]) || 0) * 60 +
      (Number(match[3]) || 0)
    );
  }

  function packagedVideoUrl(player) {
    const raw = player.getAttribute("packaged-media-json");
    if (!raw) return "";
    try {
      const permutations = JSON.parse(raw).playbackMp4s?.permutations || [];
      permutations.sort((a, b) => {
        const aSize =
          (a.source?.dimensions?.width || 0) *
          (a.source?.dimensions?.height || 0);
        const bSize =
          (b.source?.dimensions?.width || 0) *
          (b.source?.dimensions?.height || 0);
        return bSize - aSize;
      });
      return permutations[0]?.source?.url || "";
    } catch (_error) {
      return "";
    }
  }

  function contentUrl(node, fallbackCommentsUrl) {
    const attributeNames = ["content-href", "data-url", "url", "data-href-url"];
    for (const name of attributeNames) {
      const result = absoluteUrl(node.getAttribute(name));
      if (
        result &&
        result !== fallbackCommentsUrl &&
        !isBlurredImageUrl(result)
      )
        return result;
    }
    const result = firstHref(node, [
      "a.search-link",
      "a[data-click-id='body']",
      "a[data-click-id='media']",
      "a.thumbnail",
      "a.title",
      "a[href*='i.redd.it']",
      "a[href*='v.redd.it']",
    ]);
    return result && !isBlurredImageUrl(result) ? result : fallbackCommentsUrl;
  }

  function elementsIncludingOpenShadows(root, selector) {
    const results = Array.from(root.querySelectorAll(selector));
    if (root.shadowRoot) {
      results.push(...elementsIncludingOpenShadows(root.shadowRoot, selector));
    }
    root.querySelectorAll("*").forEach((element) => {
      if (element.shadowRoot) {
        results.push(
          ...elementsIncludingOpenShadows(element.shadowRoot, selector),
        );
      }
    });
    return results;
  }

  function isSinglePostPage() {
    return /\/comments\/[^/]+/i.test(location.pathname);
  }

  function unresolvedAdaptivePlayerExists() {
    return Array.from(
      document.querySelectorAll(
        "shreddit-player[preview]:not([packaged-media-json])",
      ),
    ).some(
      (player) =>
        Boolean(player.getAttribute("preview")) &&
        !elementsIncludingOpenShadows(player, "video").some((video) =>
          (video.currentSrc || video.getAttribute("src") || "").startsWith(
            "blob:",
          ),
        ),
    );
  }

  function adaptiveBlobVideo(root) {
    return elementsIncludingOpenShadows(root, "video").find((video) =>
      (video.currentSrc || video.getAttribute("src") || "").startsWith("blob:"),
    );
  }

  function requestPlayerStart(player) {
    if (!player?.getAttribute("preview")) return false;
    const video = elementsIncludingOpenShadows(player, "video").find(
      (candidate) =>
        !(candidate.currentSrc || candidate.getAttribute("src") || ""),
    );
    if (!video || typeof video.click !== "function") return false;
    video.click();
    return true;
  }

  function requestAdaptivePlayerStart() {
    document
      .querySelectorAll("shreddit-player[preview]:not([packaged-media-json])")
      .forEach(requestPlayerStart);
  }

  async function waitForAdaptivePlayer(request) {
    if (!isSinglePostPage() || !unresolvedAdaptivePlayerExists()) return;
    requestAdaptivePlayerStart();
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await wait(100);
      if (!state.open || request !== state.openRequest) return;
      if (!unresolvedAdaptivePlayerExists()) return;
    }
  }

  function isGalleryPost(node) {
    return (
      node.hasAttribute("gallery") ||
      node.getAttribute("post-type") === "gallery" ||
      node.getAttribute("data-is-gallery") === "true" ||
      Boolean(node.querySelector("gallery-carousel, .media-gallery"))
    );
  }

  function oldRedditGalleryLinks(node) {
    const selector = ".media-gallery .gallery-item-thumbnail-link";
    const liveLinks = Array.from(node.querySelectorAll(selector));
    if (liveLinks.length) return liveLinks;

    const links = [];
    node.querySelectorAll(".expando[data-cachedhtml]").forEach((expando) => {
      // Collapsed old-Reddit galleries live in escaped HTML, not child nodes.
      // A template keeps scripts and resources inert; never mount that markup.
      const template = document.createElement("template");
      template.innerHTML = expando.getAttribute("data-cachedhtml") || "";
      links.push(...template.content.querySelectorAll(selector));
    });
    return links;
  }

  function mediaFromNode(node, sourceUrl) {
    const media = [];
    const seen = new Set();
    // postMedia marks the post's own media, as opposed to a preview image
    // scraped out of a listing card for a post that links somewhere else.
    function add(kind, url, poster, postMedia) {
      const normalized = absoluteUrl(url);
      const key = canonicalMediaKey(normalized);
      if (!normalized || seen.has(key)) return;
      if (kind === "image" && isBlurredImageUrl(normalized)) return;
      seen.add(key);
      media.push({
        kind,
        url: normalized,
        poster: absoluteUrl(poster),
        postMedia: Boolean(postMedia),
      });
    }

    // On old Reddit post pages the real adaptive player is already attached
    // to a MediaSource blob. A second video element is only a muted, low-frame
    // rate seek preview, so preserve and reuse the live player when available.
    const nativeVideo = adaptiveBlobVideo(node);
    if (nativeVideo) {
      media.push({
        kind: "native-video",
        url: sourceUrl,
        poster: absoluteUrl(nativeVideo.getAttribute("poster")),
        nativeElement: nativeVideo,
      });
      return media;
    }

    oldRedditGalleryLinks(node).forEach((link) => {
      // The anchor is the full-size image; grid tiles and nested previews are
      // smaller renditions of the same item, not additional gallery slides.
      const url = absoluteUrl(link.getAttribute("href"));
      if (IMAGE_URL_RE.test(url)) add("image", url, "", true);
    });
    if (media.length) return media;

    const galleryFigures = Array.from(
      node.querySelectorAll("gallery-carousel figure"),
    );
    if (galleryFigures.length) {
      galleryFigures.forEach((figure) => {
        const player = figure.querySelector("shreddit-player");
        if (player) {
          add(
            "video",
            packagedVideoUrl(player) ||
              player.getAttribute("preview") ||
              player.getAttribute("src"),
            player.getAttribute("poster"),
          );
          return;
        }
        const image = figure.querySelector("img:not([role='presentation'])");
        if (image && usefulImage(image))
          add("image", imageUrl(image), "", true);
      });
      if (media.length) return media;
    }

    node.querySelectorAll("shreddit-player").forEach((player) => {
      const preview = player.getAttribute("preview") || "";
      // A 96p, silent clip for the seek bar's thumbnails, not the video.
      const isSeekPreview = /\/(?:CMAF|DASH)_96\.mp4(?:$|[?#])/i.test(preview);
      const packagedUrl = packagedVideoUrl(player);
      if (!packagedUrl && isSeekPreview && player.ownerDocument === document) {
        media.push({
          kind: "pending-native-video",
          url: absoluteUrl(player.getAttribute("src")) || sourceUrl,
          poster: absoluteUrl(player.getAttribute("poster")),
          playerElement: player,
        });
        return;
      }
      const hlsUrl = absoluteUrl(player.getAttribute("src"));
      // Fall back to the seek preview only where this browser cannot play
      // the HLS source by itself; a silent clip still beats a failed slide.
      const playerUrl =
        packagedUrl ||
        (isSeekPreview
          ? (canPlayHls() && hlsUrl) || absoluteUrl(preview) || hlsUrl
          : absoluteUrl(preview) || hlsUrl) ||
        firstHref(player, ["source"]);
      add("video", playerUrl, player.getAttribute("poster"));
    });
    // A shreddit-player may also contain its HLS source element. That is an
    // alternate rendition of the same post, not a second slide (and Chromium
    // cannot play the HLS URL directly).
    if (
      media.some(
        (item) => item.kind === "video" || item.kind === "pending-native-video",
      )
    )
      return media;
    node.querySelectorAll("video").forEach((video) => {
      const source =
        video.currentSrc ||
        video.getAttribute("src") ||
        (video.querySelector("source") &&
          video.querySelector("source").getAttribute("src"));
      add("video", source, video.getAttribute("poster"));
    });
    node.querySelectorAll("source").forEach((source) => {
      const elementSource = source.getAttribute("src");
      if (isVideoUrl(elementSource)) add("video", elementSource);
    });

    // A player poster is not a separate slide. Prefer the actual video when
    // Reddit has exposed any playable source in the listing card.
    if (media.some((item) => item.kind === "video")) return media;

    // Old Reddit leaves its v.redd.it player as data attributes for its own
    // script to build, so a fetched post page has these URLs but no <video>.
    const oldRedditPlayer = node.querySelector(
      "[data-mpd-url], [data-hls-url]",
    );
    if (oldRedditPlayer) {
      const mpdUrl = absoluteUrl(oldRedditPlayer.getAttribute("data-mpd-url"));
      const hlsUrl = absoluteUrl(oldRedditPlayer.getAttribute("data-hls-url"));
      const seekPreviewUrl = absoluteUrl(
        oldRedditPlayer.getAttribute("data-seek-preview-url"),
      );
      // The MPD (with sound) needs the page's dash.js; see page-bridge.js.
      // url is what plays without it: native HLS keeps the sound, otherwise
      // the silent seek preview still beats a link card.
      const url =
        (canPlayHls() && hlsUrl) || seekPreviewUrl || hlsUrl || mpdUrl;
      const before = media.length;
      add("video", url, "", true);
      if (media.length > before && mpdUrl && mpdUrl !== url) {
        media[before].mpdUrl = mpdUrl;
      }
      if (media.length) return media;
    }

    // Prefer actual linked media to a listing thumbnail. Revealed embeds may
    // still be escaped markup when Reddit has not loaded its player component.
    if (isVideoUrl(sourceUrl)) add("video", sourceUrl, "", true);
    const external = externalMedia(sourceUrl);
    if (external) add(external.kind, external.url, "", true);
    function addFrame(iframe) {
      const url = absoluteUrl(iframe.getAttribute("src"));
      if (!/^https?:\/\//i.test(url)) return;
      const iframeMedia = externalMedia(url);
      if (iframeMedia) add(iframeMedia.kind, iframeMedia.url, "", true);
    }
    node.querySelectorAll("iframe[src]").forEach(addFrame);
    node.querySelectorAll("shreddit-embed[html]").forEach((embed) => {
      // Read URLs only. Never mount Reddit's supplied HTML or run its scripts.
      const template = document.createElement("template");
      template.innerHTML = embed.getAttribute("html") || "";
      template.content.querySelectorAll("iframe[src]").forEach(addFrame);
    });
    if (media.length) return media;

    if (IMAGE_URL_RE.test(sourceUrl)) {
      // Prefer the post's original image over a second, lower-resolution
      // preview of the same image found inside the listing card.
      add("image", sourceUrl, "", true);
    } else {
      node
        .querySelectorAll(
          "gallery-carousel figure img:not([role='presentation']), faceplate-img[data-testid='search_post_thumbnail'], faceplate-img[src], faceplate-img[data-lazy-src], img[data-post-media-primary], img.preview-image, img:not([role='presentation'])",
        )
        .forEach((image) => {
          if (usefulImage(image)) add("image", imageUrl(image));
        });
    }

    return media;
  }

  function selectPostNodes(root) {
    const candidates = Array.from(root.querySelectorAll(POST_SELECTOR)).filter(
      (node) => {
        // Current Reddit wraps shreddit-post in a generic article. Prefer the
        // element that carries the actual post identity and metadata. In the
        // inverse shape (a specific search container wrapping an article), keep
        // the specific outer container.
        if (
          node.matches("article") &&
          node.querySelector(SPECIFIC_POST_SELECTOR)
        )
          return false;
        const specificParent = node.parentElement?.closest(
          SPECIFIC_POST_SELECTOR,
        );
        return !specificParent;
      },
    );
    if (candidates.length) return candidates;

    const nodes = [];
    const seen = new Set();
    root.querySelectorAll("a[href*='/comments/']").forEach((link) => {
      const node = link.closest("div, li");
      if (node && !seen.has(node)) {
        seen.add(node);
        nodes.push(node);
      }
    });
    return nodes;
  }

  function extractSlides(root) {
    const slides = [];
    const seenPostMedia = new Set();
    const seenPosts = new Set();
    selectPostNodes(root).forEach((node) => {
      if (node.closest("#redditp-presentation")) return;
      const comments = commentsUrl(node);
      const postKey =
        node.id ||
        node.getAttribute("data-fullname") ||
        trackingData(node).post?.id ||
        (comments.match(/\/comments\/([^/]+)/) || [])[1] ||
        "";
      // `article` is only a last-resort compatibility selector. Current
      // Reddit also uses it for unrelated sidebar cards and placeholders; do
      // not turn those into repeated generic "Reddit post" slides.
      const explicitPostNode = node.matches(
        "shreddit-post, .thing.link, .search-result.search-result-link, [data-id='search-media-post-unit'], [data-testid='search-post-unit'], [data-testid='post-container']",
      );
      if (!explicitPostNode && !postKey && !comments) return;
      if (postKey && seenPosts.has(postKey)) return;
      if (postKey) seenPosts.add(postKey);
      const source = contentUrl(node, comments);
      const base = {
        title: postTitle(node),
        body: postBodyText(node),
        author: postAuthor(node),
        community: postCommunity(node),
        commentsUrl: comments,
        sourceUrl: source,
        postKey,
        postNode: node,
      };
      const media = mediaFromNode(node, source);
      if (!media.length)
        media.push({ kind: "link", url: source || comments, poster: "" });
      const isGallery = isGalleryPost(node);
      const needsEnrichment =
        Boolean(comments) &&
        media.length <= 1 &&
        !isSinglePostPage() &&
        (Boolean(
          node.matches(
            "[data-testid='search-post-unit'], .search-result.search-result-link",
          ) &&
          (node.querySelector(
            "faceplate-img[data-testid='search_post_thumbnail']",
          ) ||
            media[0]?.kind === "link"),
        ) ||
          Boolean(
            node.getAttribute("post-type") === "link" &&
            media[0]?.kind === "image",
          ));
      media.forEach((item, mediaIndex) => {
        const key = `${comments || base.title}|${item.url}`;
        if (!seenPostMedia.has(key)) {
          seenPostMedia.add(key);
          slides.push(
            Object.assign({}, base, item, {
              galleryItem: isGallery ? mediaIndex + 1 : 0,
              galleryTotal: isGallery ? media.length : 0,
              needsEnrichment,
            }),
          );
        }
      });
    });
    return slides;
  }

  async function fetchRedditDocument(url) {
    const response = await fetch(url, {
      credentials: "include",
      headers: { Accept: "text/html" },
    });
    if (!response.ok) throw new Error(`Reddit returned ${response.status}`);
    return new DOMParser().parseFromString(await response.text(), "text/html");
  }

  // Old Reddit listings and search results page with a "next ›" link instead
  // of infinite scroll. Listings wrap the link in .next-button and search
  // results do not, so match on rel. A search page can list communities above
  // the posts, so the posts' link is the last one.
  function nextPageUrl(root) {
    const links = root.querySelectorAll(".nav-buttons a[rel~='next'][href]");
    const link = links[links.length - 1];
    if (!link) return "";
    // The page is fetched with the user's session, so never follow it off the
    // Reddit origin being presented.
    const url = absoluteUrl(link.getAttribute("href"));
    return url && new URL(url).origin === location.origin ? url : "";
  }

  async function enrichSlide(slide) {
    if (!slide.needsEnrichment || !slide.commentsUrl) return;
    const key = slide.postKey || slide.commentsUrl;
    if (state.enrichments.has(key)) return;
    state.enrichments.set(key, "pending");

    try {
      const doc = await fetchRedditDocument(slide.commentsUrl);
      const safePostKey = /^[\w-]+$/.test(slide.postKey || "")
        ? slide.postKey
        : "";
      const detailNode =
        (safePostKey &&
          doc.querySelector(`shreddit-post[id="${safePostKey}"]`)) ||
        doc.querySelector("shreddit-post, .thing.link");
      if (!detailNode)
        throw new Error("Post media was not present in the response");

      const detailSource = contentUrl(detailNode, slide.commentsUrl);
      const detailMedia = mediaFromNode(detailNode, detailSource);
      // Search cards carry only a title, so a text post's body is worth the
      // fetch even when the post has no media; it then stays a link card.
      const detailBody = postBodyText(detailNode);
      if (!detailMedia.length && !detailBody)
        throw new Error("Post had no supported media");
      const items = detailMedia.length ? detailMedia : [{}];
      const isGallery = isGalleryPost(detailNode);
      const replacements = items.map((item, index) =>
        Object.assign({}, slide, item, {
          body: detailBody || slide.body,
          sourceUrl: detailSource || slide.sourceUrl,
          galleryItem: isGallery ? index + 1 : 0,
          galleryTotal: isGallery ? items.length : 0,
          needsEnrichment: false,
        }),
      );

      const isPending = (candidate) =>
        candidate.needsEnrichment &&
        (candidate.postKey || candidate.commentsUrl) === key;
      const rawIndex = state.allSlides.findIndex(isPending);
      if (rawIndex < 0) return;
      state.allSlides.splice(rawIndex, 1, ...replacements);
      state.enrichments.set(key, "done");
      const slideIndex = state.slides.findIndex(isPending);
      if (slideIndex < 0) return;
      // Now that the post's real type is known, the filters may hide it.
      const shown = replacements.filter(slideVisible);
      const wasCurrent = state.index === slideIndex;
      if (slideIndex < state.index) {
        state.index += shown.length - 1;
      }
      state.slides.splice(slideIndex, 1, ...shown);
      if (wasCurrent && state.open) {
        if (slideIndex < state.slides.length) {
          state.index = slideIndex;
          render();
        } else {
          // The hidden post was the last one; look for the next match.
          state.index = Math.max(0, state.slides.length - 1);
          render();
          void loadMoreAtEnd(true);
        }
      } else if (state.open) {
        // A hidden post elsewhere changes the post count around this slide.
        syncPresentationUi();
      }
    } catch (_error) {
      // Keep the visible thumbnail/link card and allow another attempt if the
      // user revisits this slide. Reddit may return a challenge or gated page.
      state.enrichments.delete(key);
      // Swap the card in place: a render() would start another fetch at once.
      const current = state.slides[state.index];
      const loadingCard = mediaBox.querySelector(
        ".redditp__link-card--loading",
      );
      if (
        state.open &&
        loadingCard &&
        current &&
        (current.postKey || current.commentsUrl) === key
      ) {
        loadingCard.replaceWith(linkCard(current, false, false));
      }
    }
  }

  function element(tag, className, text) {
    const result = document.createElement(tag);
    if (className) result.className = className;
    if (text) result.textContent = text;
    return result;
  }

  function normalizedSettings(value) {
    const result = Object.assign({}, DEFAULT_SETTINGS);
    if (!value || typeof value !== "object") return result;
    Object.keys(DEFAULT_SETTINGS).forEach((key) => {
      if (key === "slideDurationSeconds") {
        const seconds = Number(value[key]);
        if (Number.isFinite(seconds)) {
          result[key] = Math.min(3600, Math.max(1, Math.round(seconds)));
        }
      } else if (typeof value[key] === "boolean") {
        result[key] = value[key];
      }
    });
    // Before 2026-09 this was stored inverted as `controlsCollapsed`.
    if (
      typeof value.showControls !== "boolean" &&
      typeof value.controlsCollapsed === "boolean"
    ) {
      result.showControls = !value.controlsCollapsed;
    }
    return result;
  }

  function loadSettings() {
    if (state.settingsLoaded) return Promise.resolve();
    return new Promise((resolve) => {
      function finish(value) {
        state.settings = normalizedSettings(value);
        state.settingsLoaded = true;
        resolve();
      }
      try {
        if (typeof chrome !== "undefined" && chrome.storage?.local) {
          chrome.storage.local.get(SETTINGS_KEY, (stored) => {
            if (chrome.runtime?.lastError) finish(null);
            else finish(stored?.[SETTINGS_KEY]);
          });
          return;
        }
        finish(JSON.parse(localStorage.getItem(SETTINGS_KEY) || "null"));
      } catch (_error) {
        finish(null);
      }
    });
  }

  function saveSettings() {
    const stored = Object.assign({}, state.settings);
    try {
      if (typeof chrome !== "undefined" && chrome.storage?.local) {
        chrome.storage.local.set({ [SETTINGS_KEY]: stored }, () => {
          void chrome.runtime?.lastError;
        });
      } else {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(stored));
      }
    } catch (_error) {
      // Settings remain active for this presentation if storage is blocked.
    }
  }

  const root = element("section", "redditp", "");
  root.id = "redditp-presentation";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", "redditp presentation mode");
  root.hidden = true;

  const stage = element("div", "redditp__stage", "");
  const mediaBox = element("div", "redditp__media", "");
  const empty = element("div", "redditp__empty", "");
  const emptyTitle = element("h2", "", "No posts found on this page");
  const emptyText = element(
    "p",
    "",
    "Scroll Reddit to load some posts, then try presentation mode again.",
  );
  const clearFiltersButton = element(
    "button",
    "redditp__clear-filters",
    "Remove all filters",
  );
  clearFiltersButton.type = "button";
  clearFiltersButton.hidden = true;
  empty.append(emptyTitle, emptyText, clearFiltersButton);
  stage.append(mediaBox, empty);

  const count = element("div", "redditp__count", "");
  const galleryButton = element(
    "button",
    "redditp__button redditp__gallery redditp__control-item",
    "",
  );
  galleryButton.title = "Skip the rest of this gallery (G)";
  galleryButton.setAttribute("aria-label", "Skip gallery");
  const closeButton = element("button", "redditp__button redditp__close", "×");
  closeButton.type = "button";
  closeButton.setAttribute("aria-label", "Close presentation mode");
  closeButton.title = "Close presentation mode (Esc)";
  const details = element("div", "redditp__details", "");
  const title = element("h1", "redditp__title", "");
  const meta = element("div", "redditp__meta", "");
  details.append(title, meta);

  const controls = element("nav", "redditp__controls", "");
  controls.setAttribute("aria-label", "Slideshow controls");
  const prevButton = element("button", "redditp__arrow redditp__prev", "‹");
  prevButton.setAttribute("aria-label", "Previous slide");
  prevButton.title = "Previous slide (←)";
  const settingsButton = element(
    "button",
    "redditp__button redditp__gear redditp__control-item",
    "⚙",
  );
  settingsButton.setAttribute("aria-label", "Open presentation settings");
  settingsButton.title = "Presentation settings";
  const brand = element("a", "redditp__brand redditp__control-item", "redditp");
  brand.href = README_URL;
  brand.target = "_blank";
  brand.rel = "noopener noreferrer";
  brand.title = "Open the browser extension README on GitHub";
  const autoButton = element(
    "button",
    "redditp__button redditp__playback-control redditp__control-item",
    "auto",
  );
  autoButton.title = "Advance slides automatically (A)";
  const soundButton = element(
    "button",
    "redditp__button redditp__playback-control redditp__control-item redditp__sound",
    "sound off",
  );
  const nextButton = element("button", "redditp__arrow redditp__next", "›");
  nextButton.setAttribute("aria-label", "Next slide");
  nextButton.title = "Next slide (→)";
  const sourceLink = element(
    "a",
    "redditp__button redditp__link-control redditp__control-item",
    "media",
  );
  sourceLink.title = "Open the original media in a new tab (I)";
  const commentsLink = element(
    "a",
    "redditp__button redditp__link-control redditp__control-item",
    "comments",
  );
  commentsLink.title = "Open comments in a new tab (C)";
  const collapseButton = element(
    "button",
    "redditp__button redditp__collapse",
    "−",
  );
  collapseButton.setAttribute("aria-label", "Collapse bottom controls");
  prevButton.type =
    settingsButton.type =
    autoButton.type =
    soundButton.type =
    nextButton.type =
    galleryButton.type =
    collapseButton.type =
      "button";
  sourceLink.target = commentsLink.target = "_blank";
  sourceLink.rel = commentsLink.rel = "noopener noreferrer";
  controls.append(
    settingsButton,
    brand,
    commentsLink,
    sourceLink,
    autoButton,
    soundButton,
    count,
    galleryButton,
    collapseButton,
  );

  const settingsOverlay = element("div", "redditp__settings-overlay", "");
  settingsOverlay.hidden = true;
  const settingsPanel = element("section", "redditp__settings", "");
  settingsPanel.setAttribute("role", "dialog");
  settingsPanel.setAttribute("aria-modal", "true");
  settingsPanel.setAttribute("aria-labelledby", "redditp-settings-title");
  const settingsTitle = element("h2", "", "Presentation settings");
  settingsTitle.id = "redditp-settings-title";
  const settingsClose = element("button", "redditp__settings-close", "Done");
  settingsClose.type = "button";
  settingsClose.setAttribute("aria-label", "Close presentation settings");
  const durationLabel = element(
    "label",
    "redditp__setting redditp__setting--duration",
    "",
  );
  const durationText = element("span", "", "Time per slide");
  const durationControl = element("span", "redditp__duration-control", "");
  const durationInput = element("input", "", "");
  durationInput.type = "number";
  durationInput.min = "1";
  durationInput.max = "3600";
  durationInput.step = "1";
  durationInput.setAttribute("aria-label", "Seconds per slide");
  durationControl.append(durationInput, element("span", "", "seconds"));
  durationLabel.append(durationText, durationControl);

  const settingCheckboxes = {};
  function checkboxSetting(key, labelText) {
    const label = element("label", "redditp__setting", "");
    const input = element("input", "", "");
    input.type = "checkbox";
    input.dataset.setting = key;
    settingCheckboxes[key] = input;
    label.append(input, element("span", "", labelText));
    return label;
  }

  const shortcutHelp = element("section", "redditp__shortcuts", "");
  shortcutHelp.setAttribute("aria-labelledby", "redditp-shortcuts-title");
  const shortcutTitle = element("h3", "", "Keyboard shortcuts");
  shortcutTitle.id = "redditp-shortcuts-title";
  const shortcutList = element("dl", "", "");
  [
    [["→", "PgDn", "Space"], "Next slide"],
    [["←", "PgUp"], "Previous slide"],
    [["G"], "Skip gallery / next post"],
    [["F"], "Toggle fullscreen (if available)"],
    [["M"], "Toggle video sound"],
    [["T"], "Show / hide the title panel"],
    [["P"], "Show / hide the bottom-left controls"],
    [["C"], "Open comments in a new tab"],
    [["I"], "Open the original media in a new tab"],
    [["A"], "Toggle auto-advance"],
    [["Esc"], "Close settings / slideshow"],
    [["Tab", "Shift+Tab"], "Next / previous control"],
    [["Alt+P"], "Toggle presentation (default)"],
  ].forEach(([keys, description]) => {
    const keyGroup = element("dt", "", "");
    keys.forEach((key) => keyGroup.append(element("kbd", "", key)));
    shortcutList.append(keyGroup, element("dd", "", description));
  });
  shortcutHelp.append(
    shortcutTitle,
    shortcutList,
    element(
      "p",
      "",
      "Close settings to use slide shortcuts. Your browser’s shortcuts still work.",
    ),
  );

  settingsPanel.append(
    settingsTitle,
    settingsClose,
    durationLabel,
    checkboxSetting("finishMediaOnce", "Let videos play at least once"),
    checkboxSetting("loopShortMedia", "Loop short videos until the timer ends"),
    element(
      "p",
      "redditp__setting-hint",
      "Includes GIFs played as videos. Animated images and embedded players use the slide timer.",
    ),
    checkboxSetting("skipImages", "Skip image posts"),
    checkboxSetting("skipVideos", "Skip video posts"),
    checkboxSetting("skipText", "Skip text and link-only posts"),
    checkboxSetting("skipGalleries", "Skip galleries"),
    checkboxSetting(
      "galleryFirstOnly",
      "Show only the first slide of a gallery",
    ),
    element(
      "p",
      "redditp__setting-hint",
      "Videos include GIFs played as videos and embedded players. These filters apply to feeds, not to a single post you opened.",
    ),
    checkboxSetting("showDetails", "Show the title panel"),
    checkboxSetting("showArrows", "Show previous and next arrows"),
    checkboxSetting(
      "showClose",
      "Show the close button (press Esc instead when hidden)",
    ),
    checkboxSetting("showControls", "Show the bottom panel"),
    shortcutHelp,
  );
  settingsOverlay.append(settingsPanel);
  root.append(
    stage,
    prevButton,
    nextButton,
    details,
    controls,
    closeButton,
    settingsOverlay,
  );

  function stopMedia() {
    untrackMedia();
    mediaBox.querySelectorAll("video").forEach((video) => {
      releaseRedditDash(video);
      video.pause();
      const restore = state.nativeRestores.get(video);
      if (!restore) return;
      if (restore.className === null) video.removeAttribute("class");
      else video.setAttribute("class", restore.className);
      if (restore.style === null) video.removeAttribute("style");
      else video.setAttribute("style", restore.style);
      video.controls = restore.controls;
      video.muted = restore.muted;
      video.loop = restore.loop;
      video.autoplay = restore.autoplay;
      if (restore.placeholder.isConnected) {
        restore.placeholder.replaceWith(video);
      }
      state.nativeRestores.delete(video);
    });
    state.embedKeepsOwnSound = false;
    mediaBox.replaceChildren();
  }

  // loading: the post page is being fetched for this card's real media or
  // text, so say so instead of looking like a dead end.
  function linkCard(slide, failed, loading) {
    const card = element("a", "redditp__link-card", "");
    card.href = slide.sourceUrl || slide.commentsUrl;
    card.target = "_blank";
    card.rel = "noopener noreferrer";
    if (loading) {
      card.classList.add("redditp__link-card--loading");
      card.setAttribute("aria-busy", "true");
    }
    card.append(
      element(
        "span",
        "redditp__link-icon",
        failed
          ? "Image unavailable"
          : loading
            ? /^https:\/\/v\.redd\.it\//i.test(slide.sourceUrl || "")
              ? "Loading video…"
              : "Loading post…"
            : slide.body
              ? "Text post"
              : "Open linked post",
      ),
      element("strong", "", slide.title),
    );
    if (slide.body) {
      card.append(element("div", "redditp__post-body", slide.body));
    }
    card.append(element("span", "", slide.sourceUrl || slide.commentsUrl));
    return card;
  }

  async function upgradePendingAdaptiveSlide(slide) {
    if (
      slide.kind !== "pending-native-video" ||
      !slide.playerElement ||
      slide.adaptiveUpgrade === "pending"
    )
      return;
    slide.adaptiveUpgrade = "pending";
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (!slide.adaptiveStartRequested) {
        slide.adaptiveStartRequested = requestPlayerStart(slide.playerElement);
      }
      const nativeVideo = adaptiveBlobVideo(slide.playerElement);
      if (nativeVideo) {
        slide.kind = "native-video";
        slide.nativeElement = nativeVideo;
        slide.adaptiveUpgrade = "done";
        if (state.open && state.slides[state.index] === slide) render();
        return;
      }
      await wait(100);
    }
    slide.kind = "link";
    slide.adaptiveUpgrade = "failed";
    if (state.open && state.slides[state.index] === slide) render();
  }

  // v.redd.it serves video and audio as separate DASH tracks. Old Reddit
  // already loads dash.js to join them, and page-bridge.js (running in the
  // page's world) attaches it to our element. DOM events reach the bridge
  // synchronously, so its answer is on the element when dispatchEvent returns.
  function attachRedditDash(video, slide) {
    video.setAttribute("data-redditp-mpd", slide.mpdUrl);
    video.dispatchEvent(new Event("redditp:dash-attach", { bubbles: true }));
    if (video.getAttribute("data-redditp-dash") !== "attached") return false;
    video.addEventListener(
      "redditp:dash-failed",
      () => playVideoFallback(video, slide),
      { once: true },
    );
    video.addEventListener("loadedmetadata", () => playVideo(video), {
      once: true,
    });
    return true;
  }

  function releaseRedditDash(video) {
    if (video.getAttribute("data-redditp-dash") !== "attached") return;
    video.dispatchEvent(new Event("redditp:dash-reset", { bubbles: true }));
    video.removeAttribute("data-redditp-dash");
  }

  function playVideoFallback(video, slide) {
    if (video.parentNode !== mediaBox) return;
    if (video.redditpPlayingFallback) {
      showMediaFailure(video, slide);
      return;
    }
    video.redditpPlayingFallback = true;
    releaseRedditDash(video);
    video.src = slide.url;
    playVideo(video);
  }

  function showMediaFailure(mediaElement, slide) {
    if (
      state.open &&
      state.slides[state.index] === slide &&
      mediaElement.parentNode === mediaBox
    ) {
      mediaBox.replaceChildren(linkCard(slide, true));
      slide.mediaFailed = true;
      scheduleAuto();
    }
  }

  function expandLargeImage(image, slide) {
    const longEdge = Math.max(image.naturalWidth, image.naturalHeight);
    const shortEdge = Math.min(image.naturalWidth, image.naturalHeight);
    // The post's own image is the whole point of the slide, so it fills the
    // stage at any size. The size gate only holds back preview images scraped
    // from a card for a post that links elsewhere, which are often far smaller
    // than the media they stand in for.
    image.classList.toggle(
      "redditp__image--expand",
      Boolean(slide?.postMedia) ||
        (longEdge >= MIN_EXPAND_IMAGE_LONG_EDGE &&
          shortEdge >= MIN_EXPAND_IMAGE_SHORT_EDGE),
    );
  }

  function syncPresentationUi() {
    const hasSlides = state.slides.length > 0;
    // Posts exist but the filters hide them all. Keep the controls, whose
    // gear opens the settings, so the filters can be changed back.
    const allFiltered = !hasSlides && state.allSlides.length > 0;
    if (allFiltered) {
      const hidden = new Set(state.allSlides.map(postIdentity)).size;
      emptyTitle.textContent = "No posts match your filters";
      emptyText.textContent =
        `Your filters hide ${hidden === 1 ? "the 1 post" : `all ${hidden} posts`} loaded so far. ` +
        (state.loadingMore
          ? "Looking further down the feed…"
          : "Press → or swipe to look further down the feed, or change the filters.");
    }
    clearFiltersButton.hidden = !allFiltered;
    empty.hidden = hasSlides;
    details.hidden = !hasSlides || !state.settings.showDetails;
    controls.hidden = !hasSlides && !allFiltered;
    if (!hasSlides) sourceLink.hidden = commentsLink.hidden = true;
    prevButton.hidden = nextButton.hidden =
      !hasSlides || !state.settings.showArrows;
    prevButton.disabled = !hasSlides || state.index === 0;
    nextButton.disabled =
      !hasSlides ||
      (isSinglePostPage() && state.index === state.slides.length - 1);
    closeButton.hidden = !state.settings.showClose;
    controls.classList.toggle(
      "redditp__controls--collapsed",
      !state.settings.showControls,
    );
    collapseButton.textContent = state.settings.showControls ? "−" : "+";
    collapseButton.setAttribute(
      "aria-label",
      state.settings.showControls
        ? "Collapse bottom controls"
        : "Expand bottom controls",
    );
    soundButton.textContent = state.settings.sound ? "sound on" : "sound off";
    soundButton.setAttribute("aria-pressed", String(state.settings.sound));
    soundButton.title = state.embedKeepsOwnSound
      ? "This embedded player answers only to its own sound control"
      : "Toggle video sound (M)";
    collapseButton.title = state.settings.showControls
      ? "Collapse controls (P)"
      : "Expand controls (P)";
    updateCount(state.loadingMore && isOnLastPost());
    const slide = hasSlides ? state.slides[state.index] : null;
    galleryButton.hidden = !slide?.galleryItem;
    galleryButton.textContent = slide?.galleryItem
      ? `(${slide.galleryItem}/${slide.galleryTotal})`
      : "";
  }

  // Counts posts rather than slides, so a gallery advances only its own
  // "(2/7)" counter while the post number stays put.
  function updateCount(loading) {
    if (!state.slides.length) {
      count.textContent = `0 posts${loading ? " · loading more" : ""}`;
      return;
    }
    let current = 0;
    let total = 0;
    let previous = null;
    state.slides.forEach((slide, index) => {
      const identity = postIdentity(slide);
      if (identity !== previous) total += 1;
      previous = identity;
      if (index === state.index) current = total;
    });
    count.textContent = `${current} / ${total}${loading ? " · loading more" : ""}`;
  }

  function render() {
    stopMedia();
    syncPresentationUi();
    if (!state.slides.length) return;

    const slide = state.slides[state.index];
    // Revisiting a slide retries its media, so a past failure must not keep
    // forcing the timer path.
    slide.mediaFailed = false;
    title.textContent = slide.title;
    const metaItems = [];
    if (slide.community) {
      const communityLink = element("a", "redditp__meta-link", slide.community);
      communityLink.href = redditPageUrl(slide.community, "community");
      communityLink.addEventListener("click", navigateToPresentation);
      metaItems.push(communityLink);
    }
    if (slide.author) {
      const authorLink = element("a", "redditp__meta-link", slide.author);
      authorLink.href = redditPageUrl(slide.author, "user");
      authorLink.addEventListener("click", navigateToPresentation);
      metaItems.push(authorLink);
    }
    meta.replaceChildren();
    metaItems.forEach((item, index) => {
      if (index) meta.append(document.createTextNode(" · "));
      meta.append(item);
    });
    const sourceHref = mediaHref(slide);
    sourceLink.hidden = !sourceHref;
    if (sourceHref) sourceLink.href = sourceHref;
    commentsLink.hidden = !slide.commentsUrl;
    if (slide.commentsUrl) commentsLink.href = slide.commentsUrl;

    if (slide.kind === "image") {
      const img = element("img", "redditp__image", "");
      img.alt = slide.title;
      img.addEventListener("load", () => expandLargeImage(img, slide), {
        once: true,
      });
      img.addEventListener("error", () => showMediaFailure(img, slide), {
        once: true,
      });
      img.src = slide.url;
      mediaBox.append(img);
    } else if (slide.kind === "video") {
      const video = element("video", "redditp__video", "");
      video.poster = slide.poster || "";
      video.controls = true;
      video.playsInline = true;
      video.autoplay = true;
      video.muted = !state.settings.sound;
      video.preload = "metadata";
      trackMedia(video);
      video.addEventListener("error", () => {
        // Changing src resets video.error, so an error queued by the attempt
        // being replaced must not fail the fallback.
        if (video.error) playVideoFallback(video, slide);
      });
      mediaBox.append(video);
      if (!slide.mpdUrl || !attachRedditDash(video, slide)) {
        video.redditpPlayingFallback = true;
        video.src = slide.url;
        playVideo(video);
      }
    } else if (slide.kind === "pending-native-video") {
      if (slide.poster) {
        const poster = element("img", "redditp__image", "");
        poster.alt = slide.title;
        poster.src = slide.poster;
        mediaBox.append(poster);
      } else {
        mediaBox.append(linkCard(slide, false));
      }
    } else if (
      slide.kind === "native-video" &&
      slide.nativeElement?.parentNode
    ) {
      const video = slide.nativeElement;
      const placeholder = document.createComment("redditp native video");
      video.parentNode.insertBefore(placeholder, video);
      state.nativeRestores.set(video, {
        placeholder,
        className: video.getAttribute("class"),
        style: video.getAttribute("style"),
        controls: video.controls,
        muted: video.muted,
        loop: video.loop,
        autoplay: video.autoplay,
      });
      video.className = "redditp__video";
      video.removeAttribute("style");
      video.controls = true;
      video.playsInline = true;
      video.autoplay = true;
      video.muted = !state.settings.sound;
      trackMedia(video);
      mediaBox.append(video);
      playVideo(video);
    } else if (slide.kind === "embed") {
      const iframe = element("iframe", "redditp__embed", "");
      iframe.title = slide.title;
      iframe.allow =
        "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen";
      iframe.referrerPolicy = "strict-origin-when-cross-origin";
      iframe.addEventListener("load", () => initializeEmbed(iframe));
      iframe.src = embedUrl(slide.url, !state.settings.sound);
      mediaBox.append(iframe);
      // Say so plainly when the toggle cannot reach this player, rather than
      // leaving a control that looks live and does nothing.
      state.embedKeepsOwnSound = !commandableEmbed();
      syncPresentationUi();
    } else {
      mediaBox.append(
        linkCard(
          slide,
          false,
          Boolean(slide.needsEnrichment && slide.commentsUrl),
        ),
      );
    }
    scheduleAuto();
    void enrichSlide(slide);
    void upgradePendingAdaptiveSlide(slide);
    // Start loading on the last post's first slide so the next post is ready
    // by the time its gallery ends.
    if (!isSinglePostPage() && isOnLastPost()) {
      void loadMoreAtEnd(false);
    }
  }

  function move(delta) {
    if (!state.slides.length) {
      // Every loaded post is filtered out; next looks further down the feed.
      if (delta > 0 && state.allSlides.length) void loadMoreAtEnd(true);
      return;
    }
    if (delta < 0 && state.index === 0) return;
    if (
      delta > 0 &&
      isSinglePostPage() &&
      state.index === state.slides.length - 1
    ) {
      return;
    }
    if (state.loadingMore) {
      if (delta > 0 && state.index === state.slides.length - 1) {
        state.advanceAfterLoad = true;
        updateCount(true);
        return;
      }
      if (delta < 0 && state.index + delta < lastPostStart()) {
        state.loadRequest += 1;
        state.loadingMore = false;
        state.advanceAfterLoad = false;
        document.documentElement.style.overflow = "hidden";
      }
    }
    if (delta > 0 && state.index === state.slides.length - 1) {
      void loadMoreAtEnd(true);
      return;
    }
    state.index += delta;
    render();
  }

  function skipGallery() {
    const slide = state.slides[state.index];
    if (!slide) return;
    let nextIndex = state.index + 1;
    if (slide.galleryItem) {
      const identity = postIdentity(slide);
      while (
        nextIndex < state.slides.length &&
        postIdentity(state.slides[nextIndex]) === identity
      ) {
        nextIndex += 1;
      }
    }
    if (nextIndex < state.slides.length) {
      move(nextIndex - state.index);
      return;
    }
    // Settle on the last image before using the normal end-of-feed path.
    // This keeps loading, wrapping, and single-post boundaries in move().
    if (state.index < state.slides.length - 1) {
      state.index = state.slides.length - 1;
      render();
    }
    move(1);
  }

  function lastPostStart() {
    const lastIndex = state.slides.length - 1;
    const identity = postIdentity(state.slides[lastIndex]);
    let start = lastIndex;
    while (start > 0 && postIdentity(state.slides[start - 1]) === identity) {
      start -= 1;
    }
    return start;
  }

  // With every post filtered out there is nothing before the end of the feed.
  function isOnLastPost() {
    return !state.slides.length || state.index >= lastPostStart();
  }

  function postIdentity(slide) {
    if (slide.postKey) return `post:${slide.postKey}`;
    if (slide.commentsUrl) return `comments:${slide.commentsUrl}`;
    return `fallback:${slide.title}|${slide.sourceUrl}`;
  }

  // The post type filters from the settings panel. A slide still waiting for
  // its post page has an unknown type, so it stays until enrichSlide knows.
  // A single post page is one post the viewer chose, so nothing is hidden.
  function slideVisible(slide) {
    if (isSinglePostPage()) return true;
    const settings = state.settings;
    if (slide.galleryItem) {
      if (settings.skipGalleries) return false;
      if (settings.galleryFirstOnly && slide.galleryItem > 1) return false;
    }
    if (slide.needsEnrichment) return true;
    if (slide.kind === "image") return !settings.skipImages;
    if (VIDEO_KINDS.includes(slide.kind)) return !settings.skipVideos;
    return !settings.skipText;
  }

  // Rebuild the visible slides after a filter changes. Stay on the current
  // slide when it is still shown, otherwise go to the next one that is.
  function applySlideFilters() {
    const previousCount = state.slides.length;
    const current = state.slides[state.index];
    const currentRawIndex = current ? state.allSlides.indexOf(current) : -1;
    // A load in flight counts on the old list; let a fresh one take over.
    if (state.loadingMore) {
      state.loadRequest += 1;
      state.loadingMore = false;
      state.advanceAfterLoad = false;
      document.documentElement.style.overflow = "hidden";
    }
    const visible = [];
    let nextIndex = -1;
    state.allSlides.forEach((slide, rawIndex) => {
      if (!slideVisible(slide)) return;
      if (nextIndex < 0 && rawIndex >= currentRawIndex) {
        nextIndex = visible.length;
      }
      visible.push(slide);
    });
    state.slides = visible;
    if (current && state.slides[nextIndex] === current) {
      state.index = nextIndex;
      // Same slide: leave its image or video playing.
      syncPresentationUi();
      armAutoIfNewlyMultiple(previousCount);
      if (!isSinglePostPage() && isOnLastPost()) void loadMoreAtEnd(false);
      return;
    }
    const pastEnd = nextIndex < 0;
    state.index = pastEnd ? Math.max(0, visible.length - 1) : nextIndex;
    render();
    if (pastEnd) void loadMoreAtEnd(true);
  }

  function appendNewPosts(root) {
    const existingPosts = new Set(state.allSlides.map(postIdentity));
    const additions = extractSlides(root).filter(
      (slide) => !existingPosts.has(postIdentity(slide)),
    );
    if (additions.length) state.allSlides.push(...additions);
    const shown = additions.filter(slideVisible);
    if (shown.length) state.slides.push(...shown);
    // found counts posts the filters hid, so loading knows to keep going.
    return { found: additions.length, shown: shown.length };
  }

  function wait(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }

  async function loadMoreAtEnd(advanceWhenReady) {
    if (isSinglePostPage()) return;
    if (state.loadingMore) {
      if (advanceWhenReady) {
        state.advanceAfterLoad = true;
        updateCount(true);
      }
      return;
    }
    if (!state.open || !isOnLastPost()) return;
    state.loadingMore = true;
    state.advanceAfterLoad = Boolean(advanceWhenReady);
    const request = ++state.loadRequest;
    syncPresentationUi();

    const previousCount = state.slides.length;
    const hadSlides = previousCount > 0;
    let added = appendNewPosts(document).shown;
    try {
      if (!added && state.nextPageUrl) {
        // Fetch one page, and more only while the filters hide every post
        // found; without filters a page always shows what it found.
        for (
          let page = 0;
          page < MAX_FILTERED_PAGES && !added && state.nextPageUrl;
          page += 1
        ) {
          let result;
          try {
            const doc = await fetchRedditDocument(state.nextPageUrl);
            if (!state.open || request !== state.loadRequest) return;
            state.nextPageUrl = nextPageUrl(doc);
            result = appendNewPosts(doc);
          } catch (_error) {
            // Reddit may rate-limit or return a challenge page. Wrap as at the
            // end of the listing and try this page again the next time around.
            break;
          }
          added = result.shown;
          if (!result.found) break;
          if (!added) syncPresentationUi();
        }
      } else if (!added) {
        document.documentElement.style.overflow = state.oldOverflow;
        // Give up after 20 scrolls that load nothing. Posts that load but
        // are all filtered out restart that count, up to a hard limit.
        let idleAttempts = 0;
        for (
          let attempt = 0;
          attempt < MAX_FILTERED_SCROLL_ATTEMPTS && idleAttempts < 20;
          attempt += 1
        ) {
          const scrollingElement = document.scrollingElement;
          window.scrollTo(0, scrollingElement?.scrollHeight || 0);
          await wait(200);
          if (!state.open || request !== state.loadRequest) return;
          const result = appendNewPosts(document);
          added = result.shown;
          if (added) break;
          idleAttempts = result.found ? 0 : idleAttempts + 1;
          // Keep the hidden-post count current while nothing is shown.
          if (result.found) syncPresentationUi();
        }
      }
    } finally {
      if (state.open && request === state.loadRequest) {
        document.documentElement.style.overflow = "hidden";
        state.loadingMore = false;
      }
    }

    if (!state.open || request !== state.loadRequest) return;
    const shouldAdvance = state.advanceAfterLoad;
    state.advanceAfterLoad = false;
    if (added && shouldAdvance) {
      state.index = hadSlides ? state.index + 1 : 0;
      render();
    } else if (!added && shouldAdvance) {
      state.index = 0;
      render();
    } else if (added && !hadSlides) {
      // The filters had hidden everything; show the first match found.
      state.index = 0;
      render();
    } else {
      syncPresentationUi();
      armAutoIfNewlyMultiple(previousCount);
    }
  }

  // Auto-advance arms only with more than one slide, so a lone slide (common
  // once filters hide most posts) never armed it. Arm it once that changes,
  // without restarting a timer that is already running.
  function armAutoIfNewlyMultiple(previousCount) {
    if (previousCount <= 1 && state.slides.length > 1 && !state.autoTimer) {
      armAutoTimer();
    }
  }

  function syncMediaLoop() {
    const playback = state.mediaPlayback;
    if (!playback) return;
    // Keep the first pass non-looping so its ended event can release a timer
    // that expired during playback. Later loops may be cut off by the timer.
    playback.video.loop =
      !state.autoPlaying ||
      (state.settings.loopShortMedia &&
        (!state.settings.finishMediaOnce || playback.completed));
  }

  // The slide's video drives auto-advance through these listeners, so they
  // are registered here, together with the playback they report on, and
  // removed again by untrackMedia when the slide changes.
  function trackMedia(video) {
    const playback = {
      video,
      completed: false,
      timerExpired: false,
      lastTime: 0,
      handlers: null,
    };
    const isCurrent = () => state.open && state.mediaPlayback === playback;
    // Once the timer has run out, only ended would advance the slide. A video
    // that stops short of its end gets one more slide timer instead.
    const stopped = () => {
      if (isCurrent() && playback.timerExpired && !state.autoTimer) {
        armAutoTimer();
      }
    };
    playback.handlers = {
      ended: () => {
        if (!isCurrent()) return;
        playback.completed = true;
        if (!state.autoPlaying) return;
        if (playback.timerExpired || !state.settings.loopShortMedia) {
          move(1);
        } else {
          syncMediaLoop();
          video.currentTime = 0;
          playVideo(video);
        }
      },
      // A looping video never fires ended. Its wrap from the end back to the
      // start still means the first pass has been watched.
      timeupdate: () => {
        if (!isCurrent()) return;
        if (
          video.loop &&
          video.currentTime < playback.lastTime &&
          video.duration - playback.lastTime < 1
        ) {
          playback.completed = true;
        }
        playback.lastTime = video.currentTime;
      },
      pause: stopped,
      waiting: stopped,
      stalled: stopped,
      error: stopped,
    };
    Object.keys(playback.handlers).forEach((type) => {
      video.addEventListener(type, playback.handlers[type]);
    });
    state.mediaPlayback = playback;
  }

  function untrackMedia() {
    const playback = state.mediaPlayback;
    state.mediaPlayback = null;
    if (!playback) return;
    Object.keys(playback.handlers).forEach((type) => {
      playback.video.removeEventListener(type, playback.handlers[type]);
    });
  }

  function autoTimerFired() {
    state.autoTimer = null;
    const playback = state.mediaPlayback;
    const video = playback?.video;
    // Unknown, failed, blocked, or paused media must not trap auto-advance.
    // Buffering gets the benefit of the doubt once, when the timer first runs
    // out; a video still buffering a full slide timer later moves on.
    if (
      state.settings.finishMediaOnce &&
      playback &&
      !playback.completed &&
      !state.slides[state.index]?.mediaFailed &&
      Number.isFinite(video.duration) &&
      video.duration > 0 &&
      video.currentTime > 0 &&
      !video.paused &&
      !video.ended &&
      !video.error &&
      (!playback.timerExpired ||
        video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA)
    ) {
      playback.timerExpired = true;
      // A video already buffering fires no new waiting event, so check back.
      if (video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
        armAutoTimer();
      }
      return;
    }
    move(1);
  }

  function armAutoTimer() {
    clearTimeout(state.autoTimer);
    state.autoTimer = null;
    if (state.autoPlaying && state.open && state.slides.length > 1) {
      state.autoTimer = setTimeout(
        autoTimerFired,
        state.settings.slideDurationSeconds * 1000,
      );
    }
  }

  function scheduleAuto() {
    if (state.mediaPlayback) state.mediaPlayback.timerExpired = false;
    syncMediaLoop();
    armAutoTimer();
  }

  // Playback preferences apply to the current video without restarting its
  // slide timer.
  function syncMediaPreferences() {
    syncMediaLoop();
    const playback = state.mediaPlayback;
    // With finishing turned off, a timer that already ran out no longer
    // holds the slide; give it one more slide timer rather than jumping away
    // from the settings panel.
    if (
      playback?.timerExpired &&
      !state.settings.finishMediaOnce &&
      !state.autoTimer
    ) {
      armAutoTimer();
    }
  }

  // Embeds point at a player page (youtube.com/embed/…), so prefer the post's
  // own link (youtube.com/watch?…) for them. Other kinds link the media file.
  function mediaHref(slide) {
    if (
      slide.kind === "embed" &&
      slide.sourceUrl &&
      slide.sourceUrl !== slide.commentsUrl
    )
      return slide.sourceUrl;
    // A DASH video's url is only its fallback rendition; the post's
    // v.redd.it link opens the whole video.
    if (slide.mpdUrl && slide.sourceUrl) return slide.sourceUrl;
    return slide.url || slide.sourceUrl || slide.commentsUrl;
  }

  function syncSettingsUi() {
    durationInput.value = String(state.settings.slideDurationSeconds);
    Object.keys(settingCheckboxes).forEach((key) => {
      settingCheckboxes[key].checked = state.settings[key];
    });
  }

  function openSettings() {
    state.settingsOpen = true;
    syncSettingsUi();
    settingsOverlay.hidden = false;
    settingsClose.focus({ preventScroll: true });
  }

  function closeSettings() {
    if (!state.settingsOpen) return;
    state.settingsOpen = false;
    settingsOverlay.hidden = true;
    (state.settings.showControls ? settingsButton : collapseButton).focus({
      preventScroll: true,
    });
  }

  function updateSetting(key, value) {
    state.settings[key] = value;
    saveSettings();
    // Display changes must not reload the image, restart playback, or reset
    // the current slide's timer. Only a new duration needs a fresh timer.
    syncPresentationUi();
    if (key === "slideDurationSeconds") scheduleAuto();
    else if (key === "finishMediaOnce" || key === "loopShortMedia") {
      syncMediaPreferences();
    } else if (FILTER_SETTINGS.includes(key)) {
      applySlideFilters();
    }
  }

  function toggleAuto() {
    state.autoPlaying = !state.autoPlaying;
    autoButton.textContent = state.autoPlaying ? "pause" : "auto";
    autoButton.setAttribute("aria-pressed", String(state.autoPlaying));
    scheduleAuto();
  }

  function playVideo(video) {
    video.play().catch((error) => {
      // The remembered sound setting can start a presentation without a user
      // gesture on the page, where browsers refuse unmuted autoplay. Play this
      // video muted instead; the setting stays on for later slides.
      if (error?.name !== "NotAllowedError" || video.muted) return;
      if (video.parentNode !== mediaBox) return;
      video.muted = true;
      video.play().catch(() => {});
    });
  }

  function currentEmbed() {
    return mediaBox.querySelector("iframe.redditp__embed");
  }

  // A player frame is cross-origin, so its video cannot be touched from this
  // document and no amount of DOM work will reach it. Two things still are
  // possible: ask for the opening state in the frame URL, and speak a player's
  // own message protocol where it publishes one.
  function commandableEmbed() {
    const embed = currentEmbed();
    if (!embed) return null;
    try {
      return new URL(embed.src).origin === JS_API_EMBED_ORIGIN ? embed : null;
    } catch (_error) {
      return null;
    }
  }

  function sendEmbedSound() {
    const embed = commandableEmbed();
    if (!embed?.contentWindow) return;
    try {
      embed.contentWindow.postMessage(
        JSON.stringify({
          event: "command",
          func: state.settings.sound ? "unMute" : "mute",
          args: [],
        }),
        JS_API_EMBED_ORIGIN,
      );
    } catch (_error) {
      // The frame went away between the click and the message.
    }
  }

  function initializeEmbed(embed) {
    if (embed !== commandableEmbed() || !embed.contentWindow) return;
    try {
      // YouTube's iframe protocol emits onReady after a parent announces that
      // it is listening. The load event alone can fire before the player is
      // ready to accept commands.
      embed.contentWindow.postMessage(
        JSON.stringify({ event: "listening", id: "redditp" }),
        JS_API_EMBED_ORIGIN,
      );
    } catch (_error) {
      return;
    }
    sendEmbedSound();
  }

  function onEmbedMessage(event) {
    if (event.origin !== JS_API_EMBED_ORIGIN) return;
    const embed = commandableEmbed();
    if (!embed?.contentWindow || event.source !== embed.contentWindow) return;
    let message = event.data;
    if (typeof message === "string") {
      try {
        message = JSON.parse(message);
      } catch (_error) {
        return;
      }
    }
    if (message?.event === "onReady") sendEmbedSound();
  }

  function toggleSound() {
    const video = mediaBox.querySelector("video");
    // Follow what the user hears: a video muted by the autoplay fallback is
    // silent even though the setting is on, so the toggle unmutes it.
    const sound = video ? video.muted : !state.settings.sound;
    updateSetting("sound", sound);
    if (video) video.muted = !sound;
    sendEmbedSound();
  }

  function toggleVideoFromSurface(event) {
    const video = event.target.closest?.("video.redditp__video");
    if (!video || event.button !== 0) return;
    const bounds = video.getBoundingClientRect();
    // Leave the browser's native control strip alone. Reddit also attaches a
    // click handler to its video element; intercept clicks on the picture so
    // the two handlers do not pause and immediately resume each other.
    if (event.clientY >= bounds.bottom - 56) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (video.paused) video.play().catch(() => {});
    else video.pause();
  }

  function releaseVideoFocus(event) {
    const video = event.target;
    if (
      video.tagName !== "VIDEO" ||
      document.activeElement !== video ||
      video.matches(":focus-visible")
    )
      return;
    // Clicking a native control such as mute, play or the seek bar focuses a
    // button inside the video's user-agent shadow root, and Chrome then stops
    // delivering key events to the page, so the arrow keys could no longer
    // change slides. Chrome does not dispatch the control's pointer events to
    // the page, so wait for the media event the control causes. Blurring on
    // focus instead would close the overflow menu as soon as it opened.
    // Keyboard users who tab into the player keep its native controls.
    video.blur();
  }

  function navigateToPresentation(event) {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    const href = event.currentTarget.href;
    close();
    location.assign(href);
  }

  function close() {
    if (!state.open && !state.opening) return;
    state.open = false;
    state.opening = false;
    state.autoPlaying = false;
    state.loadingMore = false;
    state.advanceAfterLoad = false;
    state.loadRequest += 1;
    state.openRequest += 1;
    state.settingsOpen = false;
    settingsOverlay.hidden = true;
    clearTimeout(state.autoTimer);
    autoButton.textContent = "auto";
    stopMedia();
    root.hidden = true;
    document.documentElement.style.overflow = state.oldOverflow;
    document.removeEventListener("keydown", onKeyDown, true);
  }

  function retire() {
    close();
    root.remove();
    document.removeEventListener("redditp:presentation-retire", retire);
    window.removeEventListener("message", onEmbedMessage);
  }

  async function open() {
    if (state.open || state.opening) return;
    const request = ++state.openRequest;
    state.opening = true;
    await loadSettings();
    if (request !== state.openRequest) {
      state.opening = false;
      return;
    }
    state.opening = false;
    state.oldOverflow = document.documentElement.style.overflow;
    state.open = true;
    root.hidden = false;
    document.documentElement.style.overflow = "hidden";
    document.addEventListener("keydown", onKeyDown, true);
    // Slides are rebuilt from the live page on every open, so the previous
    // run's enrichment results no longer refer to anything. Keeping them would
    // make enrichSlide skip every thumbnail it had already upgraded once.
    state.enrichments.clear();
    state.allSlides = [];
    state.slides = [];
    emptyTitle.textContent = "Preparing Reddit video…";
    emptyText.textContent = "Waiting for Reddit's full-quality player.";
    render();
    await waitForAdaptivePlayer(request);
    if (!state.open || request !== state.openRequest) return;
    emptyTitle.textContent = "No posts found on this page";
    emptyText.textContent =
      "Scroll Reddit to load some posts, then try presentation mode again.";
    state.allSlides = extractSlides(document);
    state.slides = state.allSlides.filter(slideVisible);
    state.nextPageUrl = nextPageUrl(document);
    state.index = Math.min(state.index, Math.max(0, state.slides.length - 1));
    render();
    // render() loads more from the last slide; with every rendered post
    // filtered out there is no slide, so look further down the feed here.
    if (!state.slides.length && state.allSlides.length) {
      void loadMoreAtEnd(true);
    }
    const initialFocus = closeButton.hidden
      ? state.settings.showControls
        ? settingsButton
        : collapseButton
      : closeButton;
    initialFocus.focus({ preventScroll: true });
  }

  function focusableElements() {
    const container = state.settingsOpen ? settingsPanel : root;
    return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
      (element) => !element.hidden && element.getClientRects().length > 0,
    );
  }

  function trapFocus(event) {
    const focusable = focusableElements();
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    const container = state.settingsOpen ? settingsPanel : root;
    if (!container.contains(active)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    } else if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function onKeyDown(event) {
    if (!state.open) return;
    // Never swallow browser and OS shortcuts such as Ctrl+F or Cmd+M; every
    // binding below is a bare key.
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (state.settingsOpen) {
      if (event.key === "Tab") {
        trapFocus(event);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeSettings();
      }
      return;
    }
    if (event.key === "Tab") {
      trapFocus(event);
      return;
    }
    if (
      event.key === "ArrowRight" ||
      event.key === "PageDown" ||
      event.key === " "
    ) {
      event.preventDefault();
      event.stopPropagation();
      move(1);
    } else if (event.key === "ArrowLeft" || event.key === "PageUp") {
      event.preventDefault();
      event.stopPropagation();
      move(-1);
    } else if (event.key.toLowerCase() === "g") {
      event.preventDefault();
      event.stopPropagation();
      skipGallery();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key.toLowerCase() === "f" && document.fullscreenEnabled) {
      event.preventDefault();
      if (document.fullscreenElement) document.exitFullscreen();
      else root.requestFullscreen().catch(() => {});
    } else if (event.key.toLowerCase() === "m") {
      event.preventDefault();
      toggleSound();
    } else if (event.key.toLowerCase() === "t") {
      event.preventDefault();
      updateSetting("showDetails", !state.settings.showDetails);
    } else if (event.key.toLowerCase() === "p") {
      event.preventDefault();
      updateSetting("showControls", !state.settings.showControls);
    } else if (event.key.toLowerCase() === "c") {
      const slide = state.slides[state.index];
      if (!slide?.commentsUrl) return;
      event.preventDefault();
      window.open(slide.commentsUrl, "_blank", "noopener,noreferrer");
    } else if (event.key.toLowerCase() === "i") {
      const slide = state.slides[state.index];
      const href = slide && mediaHref(slide);
      if (!href) return;
      event.preventDefault();
      window.open(href, "_blank", "noopener,noreferrer");
    } else if (event.key.toLowerCase() === "a") {
      event.preventDefault();
      toggleAuto();
    }
  }

  closeButton.addEventListener("click", close);
  settingsButton.addEventListener("click", openSettings);
  settingsClose.addEventListener("click", closeSettings);
  settingsOverlay.addEventListener("click", (event) => {
    if (event.target === settingsOverlay) closeSettings();
  });
  durationInput.addEventListener("change", () => {
    const seconds = Math.min(
      3600,
      Math.max(1, Math.round(Number(durationInput.value) || 1)),
    );
    durationInput.value = String(seconds);
    updateSetting("slideDurationSeconds", seconds);
  });
  Object.keys(settingCheckboxes).forEach((key) => {
    settingCheckboxes[key].addEventListener("change", () => {
      updateSetting(key, settingCheckboxes[key].checked);
    });
  });
  clearFiltersButton.addEventListener("click", () => {
    FILTER_SETTINGS.forEach((key) => {
      state.settings[key] = false;
    });
    saveSettings();
    applySlideFilters();
    // The button disappears with the empty state; keep focus in the dialog.
    (state.settings.showControls ? settingsButton : collapseButton).focus({
      preventScroll: true,
    });
  });
  collapseButton.addEventListener("click", () => {
    updateSetting("showControls", !state.settings.showControls);
  });
  mediaBox.addEventListener("click", toggleVideoFromSurface, true);
  // After clicking "mute" and "unmute" the right-left arows failed to change
  // the current slide in Chrome (seemed to work in Firefox).
  // Media events do not bubble, so listen during capture.
  ["volumechange", "play", "pause", "seeked", "ratechange"].forEach((type) => {
    mediaBox.addEventListener(type, releaseVideoFocus, true);
  });
  document.addEventListener("redditp:presentation-retire", retire);
  window.addEventListener("message", onEmbedMessage);
  prevButton.addEventListener("click", () => move(-1));
  nextButton.addEventListener("click", () => move(1));
  autoButton.addEventListener("click", toggleAuto);
  soundButton.addEventListener("click", toggleSound);
  galleryButton.addEventListener("click", skipGallery);
  root.addEventListener("pointerdown", (event) => {
    state.pointerStart = {
      x: event.clientX,
      y: event.clientY,
      id: event.pointerId,
    };
  });
  root.addEventListener("pointerup", (event) => {
    if (!state.pointerStart || state.pointerStart.id !== event.pointerId)
      return;
    const dx = event.clientX - state.pointerStart.x;
    const dy = event.clientY - state.pointerStart.y;
    state.pointerStart = null;
    if (
      Math.abs(dx) > 55 &&
      Math.abs(dx) > Math.abs(dy) &&
      !event.target.closest("button, a, video")
    ) {
      move(dx < 0 ? 1 : -1);
    }
  });

  document.documentElement.append(root);
  window.__redditpPresentation = {
    toggle() {
      if (state.open || state.opening) close();
      else open();
    },
  };
  open();
})();
