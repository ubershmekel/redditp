const path = require("path");
const fs = require("fs");
const { test, expect } = require("@playwright/test");

const extensionScript = path.resolve(
  __dirname,
  "../../browser-extension/content.js",
);
const extensionStyles = path.resolve(
  __dirname,
  "../../browser-extension/presentation.css",
);
const pageBridgeScript = path.resolve(
  __dirname,
  "../../browser-extension/page-bridge.js",
);
const autoActivateScript = path.resolve(
  __dirname,
  "../../browser-extension/auto-activate.js",
);
const linkPreviewFeedFixture = fs.readFileSync(
  path.resolve(
    __dirname,
    "../../test-data/browser-extension-link-preview-feed.html",
  ),
  "utf8",
);
const linkPreviewPostFixture = fs.readFileSync(
  path.resolve(
    __dirname,
    "../../test-data/browser-extension-link-preview-post.html",
  ),
  "utf8",
);
const staleVideoOverlayFixture = fs.readFileSync(
  path.resolve(
    __dirname,
    "../../test-data/browser-extension-stale-video-overlay.html",
  ),
  "utf8",
);

// Stands in for the dash.js that old Reddit loads for its own player, and
// injects the bridge that lends it to the extension.
async function installRedditDash(page, { failPlayback = false } = {}) {
  await page.evaluate((fail) => {
    window.__dashCalls = [];
    window.__dashResets = 0;
    const MediaPlayer = () => ({
      create() {
        const errorHandlers = [];
        return {
          on(type, handler) {
            if (type === "error") errorHandlers.push(handler);
          },
          initialize(video, url, autoPlay) {
            window.__dashCalls.push({ url, autoPlay });
            if (fail) {
              setTimeout(() => {
                errorHandlers.forEach((handler) =>
                  handler({ error: "download" }),
                );
              }, 50);
            }
          },
          reset() {
            window.__dashResets += 1;
          },
        };
      },
    });
    MediaPlayer.events = { ERROR: "error" };
    window.dashjs = { MediaPlayer };
  }, failPlayback);
  await page.addScriptTag({ path: pageBridgeScript });
}

async function canPlayHls(page) {
  return page.evaluate(() =>
    Boolean(
      document
        .createElement("video")
        .canPlayType("application/vnd.apple.mpegurl"),
    ),
  );
}

async function startPresentation(page, html, setup) {
  await page.setContent(`<base href="https://www.reddit.com/">${html}`);
  if (setup) await setup(page);
  await page.addStyleTag({ path: extensionStyles });
  await page.addScriptTag({ path: extensionScript });
}

test("extension presents old Reddit image posts and supports keyboard navigation", async ({
  page,
}) => {
  await page.route("https://i.redd.it/first.jpg", async (route) => {
    await route.fulfill({
      contentType: "image/gif",
      body: Buffer.from(
        "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
        "base64",
      ),
    });
  });
  await startPresentation(
    page,
    `
      <div class="thing link" data-url="https://i.redd.it/first.jpg" data-author="alice" data-subreddit="pics" data-permalink="/r/pics/comments/one/first/">
        <a class="title" href="https://i.redd.it/first.jpg">First old Reddit post</a>
        <a class="comments" href="/r/pics/comments/one/first/">comments</a>
      </div>
      <div class="thing link" data-url="https://example.com/story" data-author="bob" data-subreddit="news" data-permalink="/r/news/comments/two/story/">
        <a class="title" href="https://example.com/story">Second old Reddit post</a>
        <a class="comments" href="/r/news/comments/two/story/">comments</a>
      </div>
    `,
  );

  await expect(page.locator("#redditp-presentation")).toBeVisible();
  await expect(page.locator(".redditp__title")).toHaveText(
    "First old Reddit post",
  );
  await expect(page.locator(".redditp__count")).toHaveText("1 / 2");
  await expect(page.locator(".redditp__image")).toHaveAttribute(
    "src",
    "https://i.redd.it/first.jpg",
  );
  await expect(page.locator(".redditp__prev")).toBeDisabled();

  await page.keyboard.press("ArrowLeft");
  await expect(page.locator(".redditp__title")).toHaveText(
    "First old Reddit post",
  );
  await expect(page.locator(".redditp__count")).toHaveText("1 / 2");

  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__title")).toHaveText(
    "Second old Reddit post",
  );
  await expect(page.locator(".redditp__prev")).toBeEnabled();
  await expect(page.locator(".redditp__link-card")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(page.locator("#redditp-presentation")).toBeHidden();
});

test("shows the body of a Reddit text post", async ({ page }) => {
  await startPresentation(
    page,
    `
      <shreddit-post
        id="t3_textpost"
        post-title="What did I do wrong?"
        author="newbie"
        subreddit-prefixed-name="r/bjj"
        permalink="/r/bjj/comments/textpost/body/"
      >
        <shreddit-post-text-body slot="text-body">
          <div slot="text-body" class="text-neutral-content">
            <div class="md">
              <p>First paragraph of the post.</p>
              <p>Second paragraph with more context.</p>
            </div>
            <button>Read more</button>
          </div>
        </shreddit-post-text-body>
      </shreddit-post>
    `,
  );

  const postBody = page.locator(".redditp__post-body");
  await expect(postBody).toContainText("First paragraph of the post.");
  await expect(postBody).toContainText("Second paragraph with more context.");
  await expect(postBody).not.toContainText("Read more");
  await expect(page.locator(".redditp__link-icon")).toHaveText("Text post");
});

test("old Reddit combined-search cards upgrade their outbound media", async ({
  page,
}) => {
  const postUrl =
    "https://old.reddit.com/r/LoveTrash/comments/oldvideo/nature/";
  const hlsUrl = "https://v.redd.it/oldvideo/HLSPlaylist.m3u8?a=1&v=1&f=sd";
  const seekPreviewUrl = "https://v.redd.it/oldvideo/DASH_96.mp4";
  // A fetched old Reddit post page has no <video>: the player is only data
  // attributes until Reddit's own script builds it.
  await page.route(postUrl, async (route) => {
    await route.fulfill({
      contentType: "text/html",
      body: `<div class="thing link" data-fullname="t3_oldvideo" data-url="https://v.redd.it/oldvideo" data-permalink="/r/LoveTrash/comments/oldvideo/nature/" data-author="poster" data-subreddit="LoveTrash"><a class="title">Nature...</a><div class="portrait" data-hls-url="${hlsUrl}" data-mpd-url="https://v.redd.it/oldvideo/DASHPlaylist.mpd?a=1&amp;v=1&amp;f=sd" data-seek-preview-url="${seekPreviewUrl}"></div></div>`,
    });
  });
  for (const url of [hlsUrl, seekPreviewUrl]) {
    await page.route(url, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      await route.abort();
    });
  }
  await startPresentation(
    page,
    `<div class="search-result search-result-link has-thumbnail" data-fullname="t3_oldvideo"><a class="thumbnail" href="${postUrl}"></a><a class="search-title" href="${postUrl}">Nature...</a><a class="search-comments" href="${postUrl}">193 comments</a><a class="author" href="https://old.reddit.com/user/poster">poster</a><a class="search-subreddit-link" href="https://old.reddit.com/r/LoveTrash/">r/LoveTrash</a><a class="search-link" href="https://v.redd.it/oldvideo">https://v.redd.it/oldvideo</a></div>`,
  );

  await expect(page.locator(".redditp__title")).toHaveText("Nature...");
  await expect(page.locator(".redditp__meta")).toContainText("r/LoveTrash");
  // Without Reddit's dash.js the slide plays what the browser can by itself.
  await expect(page.locator(".redditp__video")).toHaveAttribute(
    "src",
    (await canPlayHls(page)) ? hlsUrl : seekPreviewUrl,
  );
  await expect(
    page.getByRole("link", { name: "media", exact: true }),
  ).toHaveAttribute("href", "https://v.redd.it/oldvideo");
});

const oldRedditTextSearchCard = (postUrl) =>
  `<div class="search-result search-result-link" data-fullname="t3_hills"><a class="search-title" href="${postUrl}">Norwegian method and hills</a><a class="search-comments" href="${postUrl}">12 comments</a><a class="author" href="https://old.reddit.com/user/runner">runner</a><a class="search-subreddit-link" href="https://old.reddit.com/r/NorwegianSinglesRun/">r/NorwegianSinglesRun</a></div>`;

test("old Reddit search text posts show a loading card, then their fetched body", async ({
  page,
}) => {
  const postUrl =
    "https://old.reddit.com/r/NorwegianSinglesRun/comments/hills/norwegian_method_and_hills/";
  let releasePost;
  const postReleased = new Promise((resolve) => {
    releasePost = resolve;
  });
  await page.route(postUrl, async (route) => {
    await postReleased;
    await route.fulfill({
      contentType: "text/html",
      body: `<div id="siteTable"><div class="thing link self" data-fullname="t3_hills" data-url="${postUrl}" data-permalink="/r/NorwegianSinglesRun/comments/hills/norwegian_method_and_hills/" data-author="runner" data-subreddit="NorwegianSinglesRun"><div class="entry"><a class="title" href="${postUrl}">Norwegian method and hills</a><div class="expando"><form class="usertext"><div class="usertext-body"><div class="md"><p>First paragraph about hills.</p><p>Second paragraph about thresholds.</p><ul><li>Tuesday</li><li>Saturday</li></ul></div></div></form></div></div></div></div><div class="commentarea"><div class="thing comment"><div class="usertext-body"><div class="md"><p>A comment reply.</p></div></div></div></div>`,
    });
  });
  await startPresentation(page, oldRedditTextSearchCard(postUrl));

  const card = page.locator(".redditp__link-card");
  await expect(page.locator(".redditp__link-icon")).toHaveText("Loading post…");
  await expect(card).toHaveAttribute("aria-busy", "true");

  releasePost();
  await expect(page.locator(".redditp__link-icon")).toHaveText("Text post");
  await expect(card).not.toHaveAttribute("aria-busy", /./);
  // The fetched page is never rendered, so paragraph breaks are rebuilt.
  expect(await page.locator(".redditp__post-body").textContent()).toBe(
    "First paragraph about hills.\n\nSecond paragraph about thresholds.\n\nTuesday\nSaturday",
  );
});

test("a failed search enrichment clears the loading card", async ({ page }) => {
  const postUrl =
    "https://old.reddit.com/r/NorwegianSinglesRun/comments/hills/norwegian_method_and_hills/";
  await page.route(postUrl, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.fulfill({ status: 500, body: "" });
  });
  await startPresentation(page, oldRedditTextSearchCard(postUrl));

  await expect(page.locator(".redditp__link-icon")).toHaveText(
    "Open linked post",
  );
  await expect(page.locator(".redditp__link-card")).not.toHaveAttribute(
    "aria-busy",
    /./,
  );
});

const oldRedditVideoPosts = `
  <div class="thing link" data-fullname="t3_dashvideo" data-url="https://v.redd.it/dashvideo" data-permalink="/r/videos/comments/dashvideo/concert/" data-author="fan" data-subreddit="videos">
    <a class="title">Concert clip</a>
    <div class="portrait" data-hls-url="https://v.redd.it/dashvideo/HLSPlaylist.m3u8" data-mpd-url="https://v.redd.it/dashvideo/DASHPlaylist.mpd?a=1&amp;v=1" data-seek-preview-url="https://v.redd.it/dashvideo/DASH_96.mp4"></div>
  </div>
  <div class="thing link" data-fullname="t3_story" data-url="https://example.com/story" data-author="bob" data-subreddit="news" data-permalink="/r/news/comments/story/after/">
    <a class="title">Story after the video</a>
  </div>
`;

test("old Reddit v.redd.it slides play their DASH tracks through Reddit's dash.js", async ({
  page,
}) => {
  await startPresentation(page, oldRedditVideoPosts, (setupPage) =>
    installRedditDash(setupPage),
  );

  const video = page.locator(".redditp__video");
  await expect(video).toHaveAttribute("data-redditp-dash", "attached");
  await expect(video).not.toHaveAttribute("src", /./);
  expect(await page.evaluate(() => window.__dashCalls)).toEqual([
    {
      url: "https://v.redd.it/dashvideo/DASHPlaylist.mpd?a=1&v=1",
      autoPlay: false,
    },
  ]);

  // Leaving the slide must stop dash.js from buffering in the background.
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__title")).toHaveText(
    "Story after the video",
  );
  expect(await page.evaluate(() => window.__dashResets)).toBe(1);
});

test("old Reddit v.redd.it slides fall back when Reddit's dash.js fails", async ({
  page,
}) => {
  const seekPreviewUrl = "https://v.redd.it/dashvideo/DASH_96.mp4";
  await page.route(seekPreviewUrl, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await route.abort();
  });
  await startPresentation(page, oldRedditVideoPosts, (setupPage) =>
    installRedditDash(setupPage, { failPlayback: true }),
  );

  const video = page.locator(".redditp__video");
  await expect(video).toHaveAttribute(
    "src",
    (await canPlayHls(page))
      ? "https://v.redd.it/dashvideo/HLSPlaylist.m3u8"
      : seekPreviewUrl,
  );
  await expect(video).not.toHaveAttribute("data-redditp-dash", /./);
  expect(await page.evaluate(() => window.__dashResets)).toBe(1);
});

test("a DASH_96 seek preview is not presented as the video", async ({
  page,
}) => {
  await startPresentation(
    page,
    `<shreddit-post id="t3_seekpreview" post-title="Seek preview only" post-type="video" content-href="https://v.redd.it/seekpreview" permalink="/r/test/comments/seekpreview/post/"><shreddit-player src="https://v.redd.it/seekpreview/HLSPlaylist.m3u8" preview="https://v.redd.it/seekpreview/DASH_96.mp4"></shreddit-player></shreddit-post>`,
  );

  await expect(page.locator(".redditp__title")).toHaveText("Seek preview only");
  await expect(
    page.locator(".redditp__media video[src*='DASH_96']"),
  ).toHaveCount(0);
});

test("arrow keys still change slides after clicking native video controls", async ({
  page,
  browserName,
}) => {
  // Only Chromium stops delivering key events once its control buttons have
  // focus, and the control positions below match Chromium's layout.
  test.skip(browserName !== "chromium", "Chromium native video controls");
  const videoUrl = "https://v.redd.it/sound/DASH_480.mp4";
  await page.route(videoUrl, async (route) => {
    await route.fulfill({
      contentType: "video/webm",
      body: fs.readFileSync(
        path.resolve(__dirname, "../../test-data/browser-extension-sound.webm"),
      ),
    });
  });
  await startPresentation(
    page,
    `
      <div class="thing link" data-url="https://v.redd.it/sound" data-author="alice" data-subreddit="videos" data-permalink="/r/videos/comments/one/sound/">
        <a class="title">Video with sound</a>
        <video src="${videoUrl}"></video>
      </div>
      <div class="thing link" data-url="https://example.com/story" data-author="bob" data-subreddit="news" data-permalink="/r/news/comments/two/story/">
        <a class="title">Story after the video</a>
      </div>
    `,
  );

  const video = page.locator(".redditp__video");
  await expect(video).toHaveJSProperty("readyState", 4);
  await expect(video).toHaveJSProperty("muted", true);
  await video.hover();
  const bounds = await video.boundingBox();

  // The overflow menu closes when the video loses focus, so opening it must
  // not release focus.
  await page.mouse.click(
    bounds.x + bounds.width - 24,
    bounds.y + bounds.height - 48,
  );
  await page.waitForTimeout(300);
  await expect(video).toBeFocused();
  await page.keyboard.press("Escape");
  await video.hover();

  await page.mouse.click(
    bounds.x + bounds.width - 120,
    bounds.y + bounds.height - 48,
  );
  await expect(video).toHaveJSProperty("muted", false);
  await expect(video).not.toBeFocused();

  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__title")).toHaveText(
    "Story after the video",
  );
});

test("old Reddit reuses its live adaptive video instead of the seek preview", async ({
  page,
}) => {
  await page.setContent(`
    <base href="https://old.reddit.com/">
    <div class="thing link" data-url="https://v.redd.it/adaptive" data-author="runner" data-subreddit="MadeMeSmile" data-permalink="/r/MadeMeSmile/comments/adaptive/post/">
      <a class="title">Adaptive video</a>
      <div id="native-player"><video id="adaptive-video" class="portrait" muted></video></div>
      <video id="seek-preview" class="portrait" muted src="https://v.redd.it/adaptive/CMAF_96.mp4"></video>
    </div>
  `);
  await page.locator("#adaptive-video").evaluate((video) => {
    video.src = URL.createObjectURL(
      new Blob(["not real media"], { type: "video/mp4" }),
    );
  });
  await page.addStyleTag({ path: extensionStyles });
  await page.addScriptTag({ path: extensionScript });

  await expect(page.locator(".redditp__media #adaptive-video")).toBeVisible();
  await expect(page.locator(".redditp__count")).toHaveText(
    "1 / 1 · loading more",
  );
  await expect(page.locator("#adaptive-video")).toHaveJSProperty(
    "controls",
    true,
  );
  await expect(page.locator(".redditp__media #seek-preview")).toHaveCount(0);

  await page.keyboard.press("Escape");
  await expect(page.locator("#native-player > #adaptive-video")).toHaveCount(1);
  await expect(page.locator("#adaptive-video")).toHaveClass("portrait");
  await expect(page.locator("#adaptive-video")).toHaveJSProperty(
    "controls",
    false,
  );
});

test("current Reddit reuses adaptive video inside an open player shadow root", async ({
  page,
  browserName,
}) => {
  const detailUrl =
    "https://www.reddit.com/r/test/comments/shadowvideo/post/?redditp=1";
  await page.route(detailUrl, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `
        <shreddit-post id="t3_shadowvideo" post-title="Shadow video" post-type="video" content-href="https://v.redd.it/shadowvideo" permalink="/r/test/comments/shadowvideo/post/">
          <shreddit-player src="https://v.redd.it/shadowvideo/HLSPlaylist.m3u8" preview="https://v.redd.it/shadowvideo/CMAF_96.mp4"></shreddit-player>
        </shreddit-post>
        <div style="height: 4000px"></div>
      `,
    }),
  );
  await page.goto(detailUrl);
  await page.locator("shreddit-player").evaluate((player) => {
    window.__redditpScrollCalls = 0;
    const originalScrollTo = window.scrollTo.bind(window);
    window.scrollTo = (...args) => {
      window.__redditpScrollCalls += 1;
      originalScrollTo(...args);
    };
    window.__redditTargetClicks = 0;
    window.__redditVideoPaused = true;
    window.__redditPlaybackCalls = { play: 0, pause: 0 };
    const shadow = player.attachShadow({ mode: "open" });
    const video = document.createElement("video");
    video.id = "shadow-adaptive-video";
    video.muted = true;
    Object.defineProperty(video, "paused", {
      configurable: true,
      get: () => window.__redditVideoPaused,
    });
    video.play = () => {
      window.__redditPlaybackCalls.play += 1;
      window.__redditVideoPaused = false;
      return Promise.resolve();
    };
    video.pause = () => {
      window.__redditPlaybackCalls.pause += 1;
      window.__redditVideoPaused = true;
    };
    video.addEventListener("click", () => {
      window.__redditTargetClicks += 1;
      if (!video.getAttribute("src")) {
        video.src = URL.createObjectURL(
          new Blob(["not real media"], { type: "video/mp4" }),
        );
      }
    });
    shadow.append(video);
  });
  await page.addStyleTag({ path: extensionStyles });
  await page.addScriptTag({ path: extensionScript });

  await expect(
    page.locator(".redditp__media #shadow-adaptive-video"),
  ).toBeVisible();
  await expect(page.locator(".redditp__count")).toContainText("1 / 1");
  await expect(page.locator(".redditp__next")).toBeDisabled();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__count")).toHaveText("1 / 1");
  expect(await page.evaluate(() => window.__redditpScrollCalls)).toBe(0);
  const playbackCalls = await page.evaluate(() => window.__redditPlaybackCalls);
  await page.getByRole("button", { name: "Collapse bottom controls" }).click();
  await page.getByRole("button", { name: "Expand bottom controls" }).click();
  expect(await page.evaluate(() => window.__redditPlaybackCalls)).toEqual(
    playbackCalls,
  );
  await expect(
    page.locator(".redditp__media video[src*='CMAF_96']"),
  ).toHaveCount(0);
  // Firefox's native video controls consume clicks on the video surface before
  // any page listener sees them, so Firefox toggles playback itself and neither
  // redditp nor Reddit's own handler runs. Only Chromium exercises this path.
  if (browserName !== "firefox") {
    await page
      .locator("#shadow-adaptive-video")
      .click({ position: { x: 300, y: 300 } });
    await expect
      .poll(() => page.evaluate(() => window.__redditVideoPaused))
      .toBe(true);
    expect(await page.evaluate(() => window.__redditTargetClicks)).toBe(1);
    await page
      .locator("#shadow-adaptive-video")
      .click({ position: { x: 300, y: 300 } });
    await expect
      .poll(() => page.evaluate(() => window.__redditVideoPaused))
      .toBe(false);
  }
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.__redditpScrollCalls)).toBe(0);

  await page.keyboard.press("Escape");
  const restored = await page.locator("shreddit-player").evaluate((player) => {
    const video = player.shadowRoot.querySelector("#shadow-adaptive-video");
    return Boolean(video && video.parentNode === player.shadowRoot);
  });
  expect(restored).toBe(true);
});

test("a dormant adaptive player upgrades when its feed slide is reached", async ({
  page,
}) => {
  await page.setContent(`
    <base href="https://www.reddit.com/">
    <shreddit-post id="t3_image" post-title="First image" content-href="https://i.redd.it/first.jpg" permalink="/r/test/comments/image/first/"></shreddit-post>
    <shreddit-post id="t3_feedvideo" post-title="Feed video" post-type="video" content-href="https://v.redd.it/feedvideo" permalink="/r/test/comments/feedvideo/post/">
      <shreddit-player src="https://v.redd.it/feedvideo/HLSPlaylist.m3u8" preview="https://v.redd.it/feedvideo/CMAF_96.mp4" poster="https://external-preview.redd.it/feedvideo.png"></shreddit-player>
    </shreddit-post>
  `);
  await page.locator("shreddit-player").evaluate((player) => {
    window.__feedPlayerStarts = 0;
    const shadow = player.attachShadow({ mode: "open" });
    const video = document.createElement("video");
    video.id = "feed-adaptive-video";
    video.addEventListener("click", () => {
      window.__feedPlayerStarts += 1;
      if (!video.getAttribute("src")) {
        video.src = URL.createObjectURL(
          new Blob(["not real media"], { type: "video/mp4" }),
        );
      }
    });
    shadow.append(video);
  });
  await page.addStyleTag({ path: extensionStyles });
  await page.addScriptTag({ path: extensionScript });

  await expect(page.locator(".redditp__title")).toHaveText("First image");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__title")).toHaveText("Feed video");
  await expect
    .poll(() => page.evaluate(() => window.__feedPlayerStarts))
    .toBe(1);
  await expect
    .poll(() =>
      page.locator("shreddit-player").evaluate((player) => {
        const video =
          document.querySelector("#feed-adaptive-video") ||
          player.shadowRoot.querySelector("#feed-adaptive-video");
        return {
          src: video?.getAttribute("src") || "",
          parent:
            video?.parentElement?.className || video?.parentNode?.nodeName,
        };
      }),
    )
    .toMatchObject({ src: /^blob:/, parent: "redditp__media" });
  await expect(
    page.locator(".redditp__media #feed-adaptive-video"),
  ).toBeVisible();
  expect(await page.evaluate(() => window.__feedPlayerStarts)).toBe(1);
  await expect(
    page.locator(".redditp__media video[src*='CMAF_96']"),
  ).toHaveCount(0);
});

test("redditp=1 asks the extension to activate on Reddit URLs", async ({
  page,
}) => {
  const url =
    "https://old.reddit.com/r/MadeMeSmile/comments/adaptive/post/?redditp=1";
  await page.route(url, (route) =>
    route.fulfill({ contentType: "text/html", body: "<main>Reddit</main>" }),
  );
  await page.goto(url);
  await page.evaluate(() => {
    window.__redditpMessage = null;
    window.chrome = {
      runtime: {
        sendMessage(message) {
          window.__redditpMessage = message;
          return Promise.resolve();
        },
      },
    };
  });
  await page.addScriptTag({ path: autoActivateScript });

  await expect
    .poll(() => page.evaluate(() => window.__redditpMessage))
    .toEqual({ type: "activate-from-url" });
});

test("extension extracts current Reddit post elements on a mobile viewport", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await startPresentation(
    page,
    `
      <shreddit-post
        post-title="A nature search result"
        author="photographer"
        subreddit-prefixed-name="r/nature"
        content-href="https://i.redd.it/nature.webp"
        permalink="/r/nature/comments/abc/a_nature_search_result/"
      >
        <img src="https://preview.redd.it/nature.webp" width="800" height="600" alt="A mountain">
      </shreddit-post>
    `,
  );

  await expect(page.locator(".redditp__title")).toHaveText(
    "A nature search result",
  );
  await expect(page.locator(".redditp__meta")).toHaveText(
    "r/nature · u/photographer",
  );
  await expect(page.locator(".redditp__meta-link").nth(0)).toHaveAttribute(
    "href",
    "https://www.reddit.com/r/nature/?redditp=1",
  );
  await expect(page.locator(".redditp__meta-link").nth(1)).toHaveAttribute(
    "href",
    "https://www.reddit.com/user/photographer/?redditp=1",
  );
  await expect(page.locator(".redditp__controls")).toBeVisible();
  await expect(page.locator(".redditp__close")).toBeInViewport();
  await expect(page.locator(".redditp__controls")).toBeInViewport();
});

test("metadata links leave the current overlay for another presentation", async ({
  page,
}) => {
  const destination = "https://www.reddit.com/r/nature/?redditp=1";
  await page.route(destination, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<main>Nature feed</main>",
    }),
  );
  await startPresentation(
    page,
    `<shreddit-post post-title="Nature" author="photographer" subreddit-prefixed-name="r/nature" content-href="https://i.redd.it/nature.jpg" permalink="/r/nature/comments/nature/post/"></shreddit-post>`,
  );

  await page.getByRole("link", { name: "r/nature" }).click();

  await expect(page).toHaveURL(destination);
  await expect(page.locator("#redditp-presentation")).toHaveCount(0);
});

test("long post titles wrap inside the title panel", async ({ page }) => {
  const longTitle =
    "AI is built to be easy, agreeable, and always available. Nietzsche’s philosophy offers a warning: if we don’t deliberately create distance from it, we risk losing power over our own thinking | Skye Cleary";
  await page.setViewportSize({ width: 390, height: 844 });
  await startPresentation(
    page,
    `<shreddit-post post-title="${longTitle}" author="Skye_Cleary" subreddit-prefixed-name="r/philosophy" content-href="https://i.redd.it/philosophy.jpg" permalink="/r/philosophy/comments/1vndrq3/post/"></shreddit-post>`,
  );

  await expect(page.locator(".redditp__title")).toHaveText(longTitle);
  const titleLayout = await page
    .locator(".redditp__title")
    .evaluate((title) => {
      const bounds = title.getBoundingClientRect();
      return {
        height: bounds.height,
        lineHeight: parseFloat(getComputedStyle(title).lineHeight),
        whiteSpace: getComputedStyle(title).whiteSpace,
        fitsWidth: title.scrollWidth <= title.clientWidth,
      };
    });
  expect(titleLayout.height).toBeGreaterThan(titleLayout.lineHeight * 2);
  expect(titleLayout.whiteSpace).toBe("normal");
  expect(titleLayout.fitsWidth).toBe(true);
  await expect(page.locator(".redditp__controls")).toBeInViewport();
});

test("current Reddit ignores repeated non-post article cards", async ({
  page,
}) => {
  await startPresentation(
    page,
    `
      <article class="sidebar-card"><h3>He tagged him!!!</h3></article>
      <article class="w-full">
        <shreddit-post
          id="t3_realpost"
          post-title="A real UFC post"
          author="fighter"
          subreddit-prefixed-name="r/ufc"
          content-href="https://i.redd.it/ufc.jpg"
          permalink="/r/ufc/comments/realpost/a_real_ufc_post/"
        >
          <img src="https://i.redd.it/ufc.jpg" width="800" height="600" alt="Fight">
        </shreddit-post>
      </article>
      <article class="sidebar-card"><h3>He tagged him!!!</h3></article>
      <article></article>
    `,
  );

  await expect(page.locator(".redditp__title")).toHaveText("A real UFC post");
  await expect(page.locator(".redditp__count")).toContainText("1 / 1");
});

test("a linked watch page becomes that host's player frame", async ({
  page,
}) => {
  await startPresentation(
    page,
    `
      <shreddit-post
        id="t3_framed"
        post-title="Linked clip"
        author="poster"
        subreddit-prefixed-name="r/clips"
        content-href="https://videohost.example/watch/some-clip-id"
        permalink="/r/clips/comments/framed/linked_clip/"
      ></shreddit-post>
    `,
  );

  await expect(page.locator(".redditp__embed")).toHaveAttribute(
    "src",
    "https://videohost.example/ifr/some-clip-id?autoplay=1&muted=1&mute=1&sound=false",
  );
});

test("a blurred or spoiler cover is not a slide before the post's media", async ({
  page,
}) => {
  await startPresentation(
    page,
    `
      <shreddit-post
        id="t3_covered"
        post-title="Covered clip"
        author="poster"
        subreddit-prefixed-name="r/clips"
        content-href="https://videohost.example/watch/covered-clip-id"
        permalink="/r/clips/comments/covered/covered_clip/"
        post-type="link"
        nsfw=""
      >
        <div slot="post-media-container">
          <shreddit-blurred-container mode="slot" reason="nsfw" blurred="">
            <div slot="blurred">
              <img alt="" role="presentation" src="https://external-preview.redd.it/cover.jpeg?blur=40&amp;format=pjpg">
              <img id="post-image" alt="r/clips - Covered clip" loading="eager" src="https://external-preview.redd.it/cover.jpeg?blur=40&amp;format=pjpg">
            </div>
            <div slot="revealed">
              <shreddit-embed html="&lt;iframe src=&quot;https://videohost.example/ifr/covered-clip-id&quot;&gt;&lt;/iframe&gt;"></shreddit-embed>
            </div>
          </shreddit-blurred-container>
        </div>
      </shreddit-post>
    `,
  );

  await expect(page.locator(".redditp__embed")).toHaveAttribute(
    "src",
    /^https:\/\/videohost\.example\/ifr\/covered-clip-id\?/,
  );
  await expect(page.locator(".redditp__image")).toHaveCount(0);
  await expect(page.locator(".redditp__count")).toHaveText("1 / 1");
});

for (const reason of ["nsfw", "spoiler"]) {
  test(`revealed ${reason === "spoiler" ? "spoiler" : "blurred"} embeds work without a source link or loaded component`, async ({
    page,
  }) => {
    await page.route("https://videohost.example/**", (route) =>
      route.fulfill({ contentType: "text/html", body: "Player" }),
    );
    await startPresentation(
      page,
      `
      <shreddit-post id="t3_revealed" post-title="Revealed clip" post-type="link" permalink="/r/clips/comments/revealed/clip/">
        <shreddit-blurred-container reason="${reason}" blurred embed-obscured>
          <div slot="blurred"><img src="https://external-preview.redd.it/cover.jpeg?blur=40&amp;format=pjpg"></div>
          <div slot="revealed"><shreddit-async-loader><shreddit-embed html="&lt;script&gt;window.suppliedEmbedRan = true&lt;/script&gt;&lt;iframe src=&quot;https://videohost.example/ifr/revealed&quot;&gt;&lt;/iframe&gt;"></shreddit-embed></shreddit-async-loader></div>
        </shreddit-blurred-container>
      </shreddit-post>`,
    );
    await expect(page.locator(".redditp__embed")).toHaveAttribute(
      "src",
      /^https:\/\/videohost\.example\/ifr\/revealed\?/,
    );
    await expect(page.locator(".redditp__image")).toHaveCount(0);
    await expect(page.locator(".redditp__count")).toHaveText("1 / 1");
    await expect(
      page.getByRole("link", { name: "media", exact: true }),
    ).toHaveAttribute("href", "https://videohost.example/ifr/revealed");
    expect(await page.evaluate(() => window.suppliedEmbedRan)).toBeUndefined();
  });
}

test("linked players replace ordinary previews instead of adding a thumbnail slide", async ({
  page,
}) => {
  await startPresentation(
    page,
    `<shreddit-post id="t3_linked" post-title="Linked clip" content-href="https://videohost.example/watch/linked" permalink="/r/clips/comments/linked/clip/">
    <img src="https://external-preview.redd.it/preview.jpg">
    <iframe src="https://videohost.example/ifr/linked"></iframe>
  </shreddit-post>`,
  );
  await expect(page.locator(".redditp__embed")).toHaveAttribute(
    "src",
    /^https:\/\/videohost\.example\/ifr\/linked\?/,
  );
  await expect(page.locator(".redditp__image")).toHaveCount(0);
  await expect(page.locator(".redditp__count")).toHaveText("1 / 1");
});

test("blurred image URLs fall back to links while revealed gallery images keep their order", async ({
  page,
}) => {
  await page.route("https://i.redd.it/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"/>',
    }),
  );
  await startPresentation(
    page,
    `
    <shreddit-post id="t3_cover" post-title="Unavailable media" content-href="https://example.com/original" permalink="/r/pics/comments/cover/post/">
      <img src="https://external-preview.redd.it/cover.jpg?blur=40">
    </shreddit-post>
    <shreddit-post id="t3_gallery_revealed" post-title="Revealed gallery" gallery permalink="/r/pics/comments/gallery_revealed/post/">
      <shreddit-blurred-container reason="spoiler" blurred><div slot="blurred"><img src="https://external-preview.redd.it/cover.jpg?blur=40"></div>
        <div slot="revealed"><gallery-carousel><figure><img src="https://i.redd.it/first.jpg"></figure><figure><img src="https://i.redd.it/second.jpg"></figure></gallery-carousel></div>
      </shreddit-blurred-container>
    </shreddit-post>`,
  );
  await expect(page.locator(".redditp__link-card")).toBeVisible();
  await expect(page.locator(".redditp__image")).toHaveCount(0);
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__image")).toHaveAttribute(
    "src",
    "https://i.redd.it/first.jpg",
  );
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__image")).toHaveAttribute(
    "src",
    "https://i.redd.it/second.jpg",
  );
});

test("a blurred source URL falls back to comments instead of linking the cover", async ({
  page,
}) => {
  await page.route("https://www.reddit.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "No exposed media" }),
  );
  await startPresentation(
    page,
    `<shreddit-post id="t3_blurred_source" post-title="Unavailable source" content-href="https://preview.redd.it/cover.jpg?blur=40" permalink="https://www.reddit.com/r/pics/comments/blurred_source/post/"><img src="https://preview.redd.it/cover.jpg?blur=40"></shreddit-post>`,
  );
  await expect(page.locator(".redditp__image")).toHaveCount(0);
  await expect(page.locator(".redditp__link-card")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "media", exact: true }),
  ).toHaveAttribute(
    "href",
    "https://www.reddit.com/r/pics/comments/blurred_source/post/",
  );
});

test("fetched post details recover a revealed embed without adding its blurred cover", async ({
  page,
}) => {
  await page.route(
    "https://www.reddit.com/r/clips/comments/detail/post/",
    (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<shreddit-post id="t3_detail" permalink="/r/clips/comments/detail/post/"><shreddit-blurred-container reason="spoiler" blurred><div slot="blurred"><img src="https://preview.redd.it/cover.jpg?blur=40"></div><div slot="revealed"><shreddit-embed html="&lt;iframe src=&quot;https://videohost.example/ifr/detail&quot;&gt;&lt;/iframe&gt;"></shreddit-embed></div></shreddit-blurred-container></shreddit-post>`,
      }),
  );
  await startPresentation(
    page,
    `<div data-testid="search-post-unit" id="t3_detail"><a href="https://www.reddit.com/r/clips/comments/detail/post/">Detail clip</a></div>`,
  );
  await expect(page.locator(".redditp__embed")).toHaveAttribute(
    "src",
    /^https:\/\/videohost\.example\/ifr\/detail\?/,
  );
  await expect(page.locator(".redditp__image")).toHaveCount(0);
  await expect(page.locator(".redditp__count")).toHaveText(/^1 \/ 1/);
});

test("a player frame that answers no command says so on the sound button", async ({
  page,
}) => {
  await startPresentation(
    page,
    `
      <shreddit-post
        id="t3_framed_sound"
        post-title="Linked clip"
        author="poster"
        subreddit-prefixed-name="r/clips"
        content-href="https://videohost.example/watch/some-clip-id"
        permalink="/r/clips/comments/framed/linked_clip/"
      ></shreddit-post>
    `,
  );

  // Silent autoplay is the opening state, so it rides along in the frame URL.
  await expect(page.locator(".redditp__embed")).toHaveAttribute(
    "src",
    "https://videohost.example/ifr/some-clip-id?autoplay=1&muted=1&mute=1&sound=false",
  );
  await expect(page.locator(".redditp__sound")).toHaveAttribute(
    "title",
    "This embedded player answers only to its own sound control",
  );
});

test("the sound button commands a player that publishes a message protocol", async ({
  page,
}) => {
  await startPresentation(
    page,
    `
      <shreddit-post
        id="t3_youtube_sound"
        post-title="YouTube interview"
        author="poster"
        subreddit-prefixed-name="r/ukraine"
        content-href="https://www.youtube.com/watch?v=l74r1s8y7uY"
        permalink="/r/ukraine/comments/youtube/interview/"
      ></shreddit-post>
    `,
  );

  const soundButton = page.locator(".redditp__sound");
  await expect(soundButton).toHaveAttribute("title", "Toggle video sound (M)");

  // The real player never loads here, so stand in for the window the command
  // is posted to and record what it receives.
  await page.evaluate(() => {
    window.__posted = [];
    Object.defineProperty(
      document.querySelector(".redditp__embed"),
      "contentWindow",
      {
        get: () => ({
          postMessage: (message, origin) =>
            window.__posted.push([message, origin]),
        }),
      },
    );
  });

  await soundButton.click();
  await expect(soundButton).toHaveText("sound on");
  expect(await page.evaluate(() => window.__posted.at(-1))).toEqual([
    JSON.stringify({ event: "command", func: "unMute", args: [] }),
    "https://www.youtube.com",
  ]);

  await soundButton.click();
  await expect(soundButton).toHaveText("sound off");
  expect(await page.evaluate(() => window.__posted.at(-1))).toEqual([
    JSON.stringify({ event: "command", func: "mute", args: [] }),
    "https://www.youtube.com",
  ]);
});

test("YouTube embeds preserve the requested start time and send a referrer", async ({
  page,
  context,
}) => {
  // The popup's first request belongs to the context. Verify its destination
  // without depending on YouTube being reachable from the test machine.
  await context.route("https://www.youtube.com/watch?**", (route) =>
    route.fulfill({ contentType: "text/html", body: "YouTube destination" }),
  );
  await startPresentation(
    page,
    `
      <shreddit-post
        id="t3_youtube"
        post-title="YouTube interview"
        author="poster"
        subreddit-prefixed-name="r/ukraine"
        content-href="https://www.youtube.com/watch?v=l74r1s8y7uY&amp;t=1167s"
        permalink="/r/ukraine/comments/youtube/interview/"
      ></shreddit-post>
    `,
  );

  await expect(page.locator(".redditp__embed")).toHaveAttribute(
    "src",
    "https://www.youtube.com/embed/l74r1s8y7uY?start=1167&enablejsapi=1&autoplay=1&muted=1&mute=1&sound=false",
  );
  await expect(page.locator(".redditp__embed")).toHaveAttribute(
    "referrerpolicy",
    "strict-origin-when-cross-origin",
  );
  await expect(page.locator(".redditp__embed")).toHaveAttribute(
    "allow",
    /(?:^|; )fullscreen(?:;|$)/,
  );
  await expect(page.locator(".redditp__embed")).not.toHaveAttribute(
    "allowfullscreen",
    "",
  );
  // The media link opens the post's own YouTube page, not the embed player.
  await expect(
    page.getByRole("link", { name: "media", exact: true }),
  ).toHaveAttribute(
    "href",
    "https://www.youtube.com/watch?v=l74r1s8y7uY&t=1167s",
  );
  const popup = page.waitForEvent("popup");
  await page.keyboard.press("i");
  expect((await popup).url()).toContain("youtube.com/watch?v=l74r1s8y7uY");
});

test("extension recognizes Reddit search media cards and packaged video", async ({
  page,
}) => {
  const videoUrl =
    "https://packaged-media.redd.it/br6s0bbf3gqe1/pb/m2-res_392p.mp4?m=DASHPlaylist.mpd";
  const hlsUrl = "https://v.redd.it/br6s0bbf3gqe1/HLSPlaylist.m3u8";
  const packagedMedia = JSON.stringify({
    playbackMp4s: {
      permutations: [
        {
          source: {
            url: videoUrl,
            dimensions: { width: 392, height: 490 },
            videoCodec: "H264",
          },
        },
      ],
    },
  });
  await page.route(videoUrl, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await route.abort();
  });
  await page.route(
    "https://external-preview.redd.it/ordinary.png",
    async (route) => {
      await route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"></svg>',
      });
    },
  );
  await startPresentation(
    page,
    `
      <search-telemetry-tracker data-faceplate-tracking-context='{"post":{"title":"Nature..."},"subreddit":{"name":"LoveTrash"}}'>
        <div data-id="search-media-post-unit">
          <a href="/r/LoveTrash/comments/1jhztnq/nature/">
            <shreddit-player src="${hlsUrl}" packaged-media-json='${packagedMedia}' poster="https://external-preview.redd.it/nature.png">
              <source src="${hlsUrl}">
              <img class="preview-image" alt="media poster" src="https://external-preview.redd.it/nature.png">
            </shreddit-player>
          </a>
        </div>
      </search-telemetry-tracker>
      <search-telemetry-tracker data-faceplate-tracking-context='{"post":{"id":"t3_next","title":"Ordinary search post"},"subreddit":{"name":"test"}}'>
        <div data-testid="search-post-unit">
          <h2><a data-testid="post-title" href="/r/test/comments/next/ordinary/">Ordinary search post</a></h2>
          <img src="https://styles.redditmedia.com/community-icon.png" width="24" height="24" alt="community icon">
          <a href="/r/test/comments/next/ordinary/" aria-label="Ordinary search post thumbnail image">
            <faceplate-img data-testid="search_post_thumbnail" src="https://external-preview.redd.it/ordinary.png" alt="Ordinary search post"></faceplate-img>
          </a>
        </div>
      </search-telemetry-tracker>
    `,
  );

  await expect(page.locator(".redditp__title")).toHaveText("Nature...");
  await expect(page.locator(".redditp__meta")).toContainText("r/LoveTrash");
  expect(await page.locator(".redditp__video").getAttribute("src")).toBe(
    videoUrl,
  );
  await expect(page.locator(".redditp__count")).toHaveText("1 / 2");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__title")).toHaveText(
    "Ordinary search post",
  );
  await expect(page.locator(".redditp__image")).toHaveAttribute(
    "src",
    "https://external-preview.redd.it/ordinary.png",
  );
});

test("thumbnail-only search results upgrade from post HTML to their actual video", async ({
  page,
}) => {
  const postUrl =
    "https://www.reddit.com/r/test/comments/upgrade/video_search_result/";
  const thumbnailUrl = "https://external-preview.redd.it/video-thumb.png";
  const previewUrl = "https://v.redd.it/video123/DASH_480.mp4";
  await page.route(thumbnailUrl, async (route) => {
    await route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"></svg>',
    });
  });
  await page.route(postUrl, async (route) => {
    await route.fulfill({
      contentType: "text/html",
      body: `<shreddit-post id="t3_upgrade" post-title="Video search result" post-type="video" content-href="https://v.redd.it/video123" permalink="/r/test/comments/upgrade/video_search_result/"><shreddit-player src="https://v.redd.it/video123/HLSPlaylist.m3u8" preview="${previewUrl}" poster="${thumbnailUrl}"><source src="https://v.redd.it/video123/HLSPlaylist.m3u8"></shreddit-player></shreddit-post>`,
    });
  });
  await page.route(previewUrl, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await route.abort();
  });
  await startPresentation(
    page,
    `<search-telemetry-tracker data-faceplate-tracking-context='{"post":{"id":"t3_upgrade","title":"Video search result"},"subreddit":{"name":"test"}}'><div data-testid="search-post-unit"><h2><a href="${postUrl}">Video search result</a></h2><a href="${postUrl}" aria-label="Video search result thumbnail image"><faceplate-img data-testid="search_post_thumbnail" src="${thumbnailUrl}" alt="Video search result"></faceplate-img></a></div></search-telemetry-tracker>`,
  );

  await expect(page.locator(".redditp__video")).toHaveAttribute(
    "src",
    previewUrl,
  );
  await expect(page.locator(".redditp__count")).toHaveText(
    "1 / 1 · loading more",
  );
  await expect(page.locator(".redditp__title")).toHaveText(
    "Video search result",
  );
});

test("the final slide automatically loads newly rendered Reddit posts", async ({
  page,
}) => {
  await startPresentation(
    page,
    `
      <shreddit-post id="t3_first" post-title="First loaded post" content-href="https://i.redd.it/first-loaded.jpg" permalink="/r/test/comments/first/first_loaded_post/"></shreddit-post>
      <div style="height: 4000px"></div>
    `,
  );
  await expect(page.locator(".redditp__count")).toHaveText(
    "1 / 1 · loading more",
  );
  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      "beforeend",
      `
        <shreddit-post id="t3_second" post-title="Newly loaded post" content-href="https://i.redd.it/newly-loaded.jpg" permalink="/r/test/comments/second/newly_loaded_post/"></shreddit-post>
        <shreddit-post id="t3_third" post-title="Another loaded post" content-href="https://i.redd.it/another-loaded.jpg" permalink="/r/test/comments/third/another_loaded_post/"></shreddit-post>
      `,
    );
  });

  await expect(page.locator(".redditp__title")).toHaveText("First loaded post");
  await expect(page.locator(".redditp__count")).toHaveText("1 / 3");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__title")).toHaveText("Newly loaded post");
  await expect(page.locator(".redditp__count")).toHaveText("2 / 3");
});

test("the final slide loads old Reddit's next listing pages", async ({
  page,
}) => {
  await page.route("https://i.redd.it/**", (route) => route.abort());
  const listing = "https://www.reddit.com/r/aww+pics/";
  const pages = [
    { url: listing, after: "t3_one", title: "First page post" },
    {
      url: `${listing}?count=25&after=t3_one`,
      after: "t3_two",
      title: "Second page post",
    },
    {
      url: `${listing}?count=50&after=t3_two`,
      after: "",
      title: "Third page post",
    },
  ];
  pages.forEach(({ url, after, title }, index) =>
    page.route(url, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `
          <div class="thing link" data-fullname="t3_${index}" data-url="https://i.redd.it/${index}.jpg" data-permalink="/r/aww/comments/${index}/post/">
            <a class="title">${title}</a>
          </div>
          <div class="nav-buttons"><span class="nextprev">view more:
            ${after ? `<span class="next-button"><a href="${listing}?count=${(index + 1) * 25}&amp;after=${after}" rel="nofollow next">next ›</a></span>` : ""}
          </span></div>
        `,
      }),
    ),
  );
  await page.goto(listing);
  await page.addStyleTag({ path: extensionStyles });
  await page.addScriptTag({ path: extensionScript });

  await expect(page.locator(".redditp__title")).toHaveText("First page post");
  await expect(page.locator(".redditp__count")).toHaveText("1 / 2");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__title")).toHaveText("Second page post");
  await expect(page.locator(".redditp__count")).toHaveText("2 / 3");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__title")).toHaveText("Third page post");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__title")).toHaveText("First page post");
  await expect(page.locator(".redditp__count")).toHaveText("1 / 3");
});

function oldListingPost(id, title) {
  return `<div class="thing link" data-fullname="t3_${id}" data-url="https://i.redd.it/${id}.jpg" data-permalink="/r/aww/comments/${id}/post/"><a class="title">${title}</a></div>`;
}

async function openOldListing(page, url) {
  await page.goto(url);
  await page.addStyleTag({ path: extensionStyles });
  await page.addScriptTag({ path: extensionScript });
}

// Old Reddit search results put the next link straight in .nav-buttons,
// without the .next-button wrapper that listings use.
test("the final slide loads old Reddit's next search results page", async ({
  page,
}) => {
  await page.route("https://i.redd.it/**", (route) => route.abort());
  const search = "https://www.reddit.com/r/aww/search?q=cat&restrict_sr=on";
  const result = (id, title) =>
    `<div class="search-result search-result-link" data-fullname="t3_${id}"><a class="search-title" href="https://www.reddit.com/r/aww/comments/${id}/post/">${title}</a><a class="search-comments" href="https://www.reddit.com/r/aww/comments/${id}/post/">3 comments</a><a class="search-link" href="https://i.redd.it/${id}.jpg">https://i.redd.it/${id}.jpg</a></div>`;
  await page.route(search, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `
        <div class="search-result-listing">
          <footer><div class="nav-buttons"><span class="nextprev">view more:
            <a href="${search}&amp;type=sr&amp;count=3&amp;after=t5_one" rel="nofollow next">next ›</a>
          </span></div></footer>
        </div>
        <div class="search-result-listing">
          ${result("one", "First results post")}
          <footer><div class="nav-buttons"><span class="nextprev">view more:
            <a href="${search}&amp;count=25&amp;after=t3_one" rel="nofollow next">next ›</a>
          </span></div></footer>
        </div>
      `,
    }),
  );
  await page.route(`${search}&count=25&after=t3_one`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<div class="search-result-listing">${result("two", "Second results post")}</div>`,
    }),
  );
  await openOldListing(page, search);

  await expect(page.locator(".redditp__title")).toHaveText(
    "First results post",
  );
  await expect(page.locator(".redditp__count")).toHaveText("1 / 2");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__title")).toHaveText(
    "Second results post",
  );
});

test("a next listing page that fails to load wraps and is retried", async ({
  page,
}) => {
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.route("https://i.redd.it/**", (route) => route.abort());
  const listing = "https://www.reddit.com/r/aww+pics/";
  let rateLimited = true;
  await page.route(listing, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `
        ${oldListingPost("a", "Post A")}
        ${oldListingPost("b", "Post B")}
        <div class="nav-buttons"><span class="nextprev">view more:
          <span class="next-button"><a href="${listing}?count=25&amp;after=t3_b" rel="nofollow next">next ›</a></span>
        </span></div>
      `,
    }),
  );
  await page.route(`${listing}?count=25&after=t3_b`, (route) =>
    rateLimited
      ? route.fulfill({ status: 429, body: "slow down" })
      : route.fulfill({
          contentType: "text/html",
          body: oldListingPost("c", "Post C"),
        }),
  );
  await openOldListing(page, listing);

  await expect(page.locator(".redditp__title")).toHaveText("Post A");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__title")).toHaveText("Post B");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__title")).toHaveText("Post A");
  await expect(page.locator(".redditp__count")).toHaveText("1 / 2");
  expect(pageErrors).toEqual([]);

  rateLimited = false;
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__title")).toHaveText("Post B");
  await expect(page.locator(".redditp__count")).toHaveText("2 / 3");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__title")).toHaveText("Post C");
});

test("a next link that leaves the Reddit origin is not followed", async ({
  page,
}) => {
  const offSiteRequests = [];
  await page.route("https://i.redd.it/**", (route) => route.abort());
  await page.route("https://elsewhere.example/**", (route) => {
    offSiteRequests.push(route.request().url());
    return route.fulfill({
      contentType: "text/html",
      headers: {
        "access-control-allow-origin": "https://www.reddit.com",
        "access-control-allow-credentials": "true",
      },
      body: oldListingPost("x", "Off-site post"),
    });
  });
  const listing = "https://www.reddit.com/r/aww+pics/";
  await page.route(listing, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `
        ${oldListingPost("a", "Only post")}
        <div class="nav-buttons"><span class="nextprev">view more:
          <span class="next-button"><a href="https://elsewhere.example/page" rel="nofollow next">next ›</a></span>
        </span></div>
      `,
    }),
  );
  await openOldListing(page, listing);

  await expect(page.locator(".redditp__title")).toHaveText("Only post");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__count")).toHaveText("1 / 1");
  await expect(page.locator(".redditp__title")).toHaveText("Only post");
  expect(offSiteRequests).toEqual([]);
});

// Minimal old-Reddit gallery structure from the reported food+scenery DOM.
const oldGalleryIds = [
  "w7ko4xfmlklh1",
  "xz2bqxfmlklh1",
  "aoffmyfmlklh1",
  "q5qbzwfmlklh1",
  "uur6cxfmlklh1",
];
const oldGalleryUrl = "https://www.reddit.com/gallery/1vy9ca0";
const oldGalleryComments =
  "https://www.reddit.com/r/food/comments/1vy9ca0/pie/";
const oldGalleryImage = (id) =>
  `https://preview.redd.it/${id}.jpg?width=1170&format=pjpg&auto=webp&s=fixture`;

function oldGalleryPost(expanded = false) {
  const escape = (html) =>
    html.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const gallery = `<div class="media-gallery">
    <div class="gallery-tiles">${oldGalleryIds.map((id) => `<img class="preview" src="https://preview.redd.it/${id}.jpg?width=108" width="108" height="105">`).join("")}</div>
    ${oldGalleryIds.map((id, index) => `<div class="gallery-preview" style="display:none"><a class="gallery-item-thumbnail-link" data-position="${index + 1}" href="${escape(oldGalleryImage(id))}"><img class="preview" src="https://preview.redd.it/${id}.jpg?width=640" width="786" height="768"></a></div>`).join("")}
    <script>window.cachedGalleryScriptRan = true;</script>
    </div>`;
  return `<div class="thing link" data-fullname="t3_1vy9ca0" data-is-gallery="true" data-url="${oldGalleryUrl}" data-permalink="${oldGalleryComments}" data-author="baker" data-subreddit="food">
    <a class="title" href="${oldGalleryUrl}">Apple pie gallery</a>
    <div class="expando" data-cachedhtml="${escape(gallery)}">${expanded ? gallery.replace(/<script>.*?<\/script>/, "") : '<span class="error">loading...</span>'}</div>
  </div>`;
}

for (const expanded of [false, true]) {
  test(`old Reddit ${expanded ? "expanded" : "cached"} galleries use full-size images without duplicates`, async ({
    page,
  }) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("https://preview.redd.it/**", (route) =>
      route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="1170" height="1140"/>',
      }),
    );
    const url = "https://www.reddit.com/r/food+scenery/?redditp=1";
    await page.route(url, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: oldGalleryPost(expanded),
      }),
    );
    await page.goto(url);
    await page.addStyleTag({ path: extensionStyles });
    await page.addScriptTag({ path: extensionScript });

    await expect(page.locator(".redditp__count")).toHaveText("1 / 1");
    for (let index = 0; index < oldGalleryIds.length; index += 1) {
      await expect(page.locator(".redditp__image")).toHaveAttribute(
        "src",
        oldGalleryImage(oldGalleryIds[index]),
      );
      await expect(page.locator(".redditp__gallery")).toHaveText(
        `(${index + 1}/5)`,
      );
      if (index < oldGalleryIds.length - 1) {
        if (index % 2) await page.keyboard.press("ArrowRight");
        else await page.locator(".redditp__next").click();
      }
    }
    await expect(
      page.getByRole("link", { name: "comments", exact: true }),
    ).toHaveAttribute("href", oldGalleryComments);
    await expect(
      page.getByRole("link", { name: "media", exact: true }),
    ).toHaveAttribute("href", oldGalleryImage(oldGalleryIds[4]));
    for (const [width, height] of [
      [360, 780],
      [390, 844],
      [393, 852],
      [412, 915],
      [1920, 1080],
      [2560, 1440],
    ]) {
      await page.setViewportSize({ width, height });
      const previous = page.locator(".redditp__prev");
      await expect(previous).toBeInViewport();
      await expect(page.locator(".redditp__controls")).toBeInViewport();
      await previous.click();
      await expect(page.locator(".redditp__gallery")).toHaveText("(4/5)");
      // Exercise the touch-pointer swipe handler without relying on Chromium's
      // touch-only emulation, so this also runs in Firefox.
      const stage = page.locator(".redditp__stage");
      await stage.dispatchEvent("pointerdown", {
        pointerType: "touch",
        pointerId: 1,
        clientX: 250,
        clientY: 300,
      });
      await stage.dispatchEvent("pointerup", {
        pointerType: "touch",
        pointerId: 1,
        clientX: 100,
        clientY: 300,
      });
      await expect(page.locator(".redditp__gallery")).toHaveText("(5/5)");
    }
    expect(
      await page.evaluate(() => window.cachedGalleryScriptRan),
    ).toBeUndefined();
    expect(errors).toEqual([]);
  });
}

test("G skips only the current gallery and advances ordinary posts", async ({
  page,
}) => {
  await page.route("https://preview.redd.it/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"/>',
    }),
  );
  await startPresentation(
    page,
    `${oldGalleryPost()}
    <shreddit-post id="t3_nextgallery" post-title="Next gallery" gallery content-href="https://www.reddit.com/gallery/nextgallery" permalink="/r/pics/comments/nextgallery/post/">
      <gallery-carousel>
        <figure><img src="https://preview.redd.it/next-1.jpg"></figure>
        <figure><img src="https://preview.redd.it/next-2.jpg"></figure>
      </gallery-carousel>
    </shreddit-post>
    <div class="thing link" data-url="https://example.com/after"><a class="title">After galleries</a></div>
    <div class="thing link" data-url="https://example.com/final"><a class="title">Final post</a></div>`,
  );
  await expect(page.locator(".redditp__count")).toHaveText("1 / 4");

  await page
    .getByRole("button", { name: "Open presentation settings" })
    .click();
  await page.keyboard.press("g");
  await expect(page.locator(".redditp__count")).toHaveText("1 / 4");
  await page
    .getByRole("button", { name: "Close presentation settings" })
    .click();

  await page.keyboard.press("g");
  await expect(page.locator(".redditp__title")).toHaveText("Next gallery");
  await expect(page.locator(".redditp__gallery")).toHaveText("(1/2)");
  await expect(page.locator(".redditp__count")).toHaveText("2 / 4");
  // The gallery counter must not wrap the controls onto a second row.
  const controlsBox = await page.locator(".redditp__controls").boundingBox();
  const countBox = await page.locator(".redditp__count").boundingBox();
  expect(controlsBox.height).toBeLessThan(countBox.height * 2);
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator(".redditp__gallery")).toHaveText("(5/5)");
  await expect(page.locator(".redditp__count")).toHaveText("1 / 4");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Shift+G");
  await expect(page.locator(".redditp__count")).toHaveText("2 / 4");
  await expect(page.locator(".redditp__gallery")).toHaveAttribute(
    "title",
    /\(G\)/,
  );
  await page.locator(".redditp__gallery").click();
  await expect(page.locator(".redditp__title")).toHaveText("After galleries");
  await expect(page.locator(".redditp__gallery")).toBeHidden();
  await page.keyboard.press("g");
  await expect(page.locator(".redditp__title")).toHaveText("Final post");
});

test("G at the final gallery waits for more posts and otherwise wraps", async ({
  page,
}) => {
  await page.route("https://preview.redd.it/**", (route) => route.abort());
  await startPresentation(page, oldGalleryPost());
  await page.keyboard.press("g");
  await expect(page.locator(".redditp__count")).toHaveText(
    "1 / 1 · loading more",
  );
  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      "beforeend",
      '<div class="thing link" data-url="https://example.com/new"><a class="title">Newly loaded post</a></div>',
    );
  });
  await expect(page.locator(".redditp__title")).toHaveText("Newly loaded post");
  await page.keyboard.press("g");
  await expect(page.locator(".redditp__count")).toHaveText("1 / 2");
  await expect(page.locator(".redditp__gallery")).toHaveText("(1/5)");
  // Skipping a gallery with no next post must also wrap safely.
  await page.keyboard.press("Escape");
  await page.evaluate(() =>
    document.querySelector('[data-url="https://example.com/new"]').remove(),
  );
  await page.evaluate(() => window.__redditpPresentation.toggle());
  await page.keyboard.press("g");
  await expect(page.locator(".redditp__count")).toHaveText("1 / 1");
});

test("the last gallery starts loading more posts from its first image", async ({
  page,
}) => {
  await page.route("https://preview.redd.it/**", (route) => route.abort());
  await startPresentation(page, oldGalleryPost());
  await expect(page.locator(".redditp__count")).toHaveText(
    "1 / 1 · loading more",
  );
  await expect(page.locator(".redditp__gallery")).toHaveText("(1/5)");

  // Browsing the gallery keeps working while the next posts load.
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__gallery")).toHaveText("(2/5)");
  await page.locator(".redditp__button", { hasText: "auto" }).click();
  await expect(
    page.locator(".redditp__button", { hasText: "pause" }),
  ).toBeVisible();
  const controlsBox = await page.locator(".redditp__controls").boundingBox();
  const countBox = await page.locator(".redditp__count").boundingBox();
  expect(controlsBox.height).toBeLessThan(countBox.height * 2);
  await page.locator(".redditp__button", { hasText: "pause" }).click();

  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      "beforeend",
      '<div class="thing link" data-url="https://example.com/new"><a class="title">Newly loaded post</a></div>',
    );
  });
  await expect(page.locator(".redditp__count")).toHaveText("1 / 2");
  await expect(page.locator(".redditp__gallery")).toHaveText("(2/5)");
});

test("G on a single-post gallery stops at its last image", async ({ page }) => {
  await page.route(oldGalleryComments, (route) =>
    route.fulfill({ contentType: "text/html", body: oldGalleryPost() }),
  );
  await page.route("https://preview.redd.it/**", (route) => route.abort());
  await page.goto(oldGalleryComments);
  await page.addStyleTag({ path: extensionStyles });
  await page.addScriptTag({ path: extensionScript });
  await page.keyboard.press("g");
  await expect(page.locator(".redditp__count")).toHaveText("1 / 1");
  await expect(page.locator(".redditp__gallery")).toHaveText("(5/5)");
  await expect(page.locator(".redditp__next")).toBeDisabled();
  await page.keyboard.press("g");
  await expect(page.locator(".redditp__count")).toHaveText("1 / 1");
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator(".redditp__gallery")).toHaveText("(4/5)");
});

test("old Reddit search enrichment recognizes cached galleries", async ({
  page,
}) => {
  await page.route(oldGalleryComments, (route) =>
    route.fulfill({ contentType: "text/html", body: oldGalleryPost() }),
  );
  await page.route("https://preview.redd.it/**", (route) => route.abort());
  await startPresentation(
    page,
    `<div class="search-result search-result-link" data-fullname="t3_1vy9ca0"><a class="search-title" href="${oldGalleryComments}">Apple pie gallery</a><a class="search-comments" href="${oldGalleryComments}">comments</a><a class="search-link" href="${oldGalleryUrl}">gallery</a></div>`,
  );
  await expect(page.locator(".redditp__count")).toHaveText("1 / 1");
  await expect(page.locator(".redditp__gallery")).toHaveText("(1/5)");
});

test("old Reddit galleries without usable cached media keep their link fallback", async ({
  page,
}) => {
  await startPresentation(
    page,
    `<div class="thing link" data-is-gallery="true" data-url="${oldGalleryUrl}"><a class="title">Unavailable gallery</a><div class="expando" data-cachedhtml="&lt;div class=&quot;media-gallery&quot;&gt;&lt;a class=&quot;gallery-item-thumbnail-link&quot; href=&quot;javascript:alert(1)&quot;&gt;"></div></div>`,
  );
  await expect(page.locator(".redditp__link-card")).toHaveAttribute(
    "href",
    oldGalleryUrl,
  );
  await expect(page.locator(".redditp__count")).toHaveText("1 / 1");
});

test("extension expands lazy Reddit galleries in order without decorative duplicates", async ({
  page,
}) => {
  const imagePattern = /https:\/\/preview\.redd\.it\/gallery-[123]\.jpg.*/;
  await page.route(imagePattern, async (route) => {
    await route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="100%" height="100%" fill="green"/></svg>',
    });
  });
  await startPresentation(
    page,
    `
      <shreddit-post post-title="Gallery post" author="artist" subreddit-prefixed-name="r/pics" gallery post-type="gallery" content-href="https://www.reddit.com/gallery/gallery1" permalink="/r/pics/comments/gallery1/gallery_post/">
        <gallery-carousel>
          <figure>
            <img role="presentation" src="https://preview.redd.it/gallery-1.jpg?width=640">
            <img alt="Gallery post" srcset="https://preview.redd.it/gallery-1.jpg?width=320 320w, https://preview.redd.it/gallery-1.jpg?width=1080 1080w">
          </figure>
          <figure><img alt="Gallery post" data-lazy-srcset="https://preview.redd.it/gallery-2.jpg?width=320 320w, https://preview.redd.it/gallery-2.jpg?width=1080 1080w"></figure>
          <figure><img alt="Gallery post" data-lazy-src="https://preview.redd.it/gallery-3.jpg?width=1080"></figure>
        </gallery-carousel>
      </shreddit-post>
    `,
  );

  await expect(page.locator(".redditp__count")).toHaveText("1 / 1");
  await expect(page.locator(".redditp__gallery")).toHaveText("(1/3)");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__gallery")).toHaveText("(2/3)");
  await expect(page.locator(".redditp__image")).toHaveAttribute(
    "src",
    /gallery-2\.jpg\?width=1080/,
  );
});

test("portrait images are contained by the stage instead of clipped", async ({
  page,
}) => {
  await page.route("https://i.redd.it/portrait.jpg", async (route) => {
    await route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="2268" height="4032"><rect width="100%" height="100%" fill="blue"/></svg>',
    });
  });
  await startPresentation(
    page,
    `<shreddit-post post-title="Portrait" content-href="https://i.redd.it/portrait.jpg" permalink="/r/pics/comments/portrait/post/"></shreddit-post>`,
  );

  const viewports = [
    { width: 360, height: 780 },
    { width: 390, height: 844 },
    { width: 393, height: 852 },
    { width: 412, height: 915 },
    { width: 1920, height: 1080 },
    { width: 2560, height: 1440 },
  ];
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    const dimensions = await page.locator(".redditp__image").evaluate((img) => {
      const image = img.getBoundingClientRect();
      const media = img.parentElement.getBoundingClientRect();
      const controls = document
        .querySelector(".redditp__controls")
        .getBoundingClientRect();
      return {
        imageWidth: image.width,
        imageHeight: image.height,
        mediaWidth: media.width,
        mediaHeight: media.height,
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        objectFit: getComputedStyle(img).objectFit,
        controlsRight: controls.right,
        controlsBottom: controls.bottom,
      };
    });
    expect(dimensions.naturalWidth).toBe(2268);
    expect(dimensions.naturalHeight).toBe(4032);
    expect(dimensions.imageWidth).toBeLessThanOrEqual(dimensions.mediaWidth);
    expect(dimensions.imageHeight).toBeLessThanOrEqual(dimensions.mediaHeight);
    expect(dimensions.controlsRight).toBeLessThanOrEqual(viewport.width);
    expect(dimensions.controlsBottom).toBeLessThanOrEqual(viewport.height);
    expect(dimensions.objectFit).toBe("contain");
  }
});

test("small link-preview images are not stretched beyond their natural size", async ({
  page,
}) => {
  const previewUrl = "https://external-preview.redd.it/link-preview.png";
  await page.route(previewUrl, async (route) => {
    await route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="868" height="488"></svg>',
    });
  });
  await startPresentation(
    page,
    `<shreddit-post post-title="Linked article" content-href="https://example.com/article" permalink="/r/news/comments/preview/article/"><img src="${previewUrl}" width="640" height="360" alt="Linked article"></shreddit-post>`,
  );

  const size = await page.locator(".redditp__image").evaluate((image) => {
    const bounds = image.getBoundingClientRect();
    return {
      width: bounds.width,
      height: bounds.height,
      naturalWidth: image.naturalWidth,
      naturalHeight: image.naturalHeight,
    };
  });
  expect(size).toEqual({
    width: 868,
    height: 488,
    naturalWidth: 868,
    naturalHeight: 488,
  });
});

test("a small direct image post still fills the stage", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const gifUrl = "https://i.redd.it/small.gif";
  await page.route(gifUrl, async (route) => {
    await route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"></svg>',
    });
  });
  await startPresentation(
    page,
    `<div class="thing link" data-url="${gifUrl}" data-author="alice" data-subreddit="gifs" data-permalink="/r/gifs/comments/one/small/">
      <a class="title" href="${gifUrl}">A small gif</a>
      <a class="comments" href="/r/gifs/comments/one/small/">comments</a>
    </div>`,
  );

  const dimensions = await page.locator(".redditp__image").evaluate((image) => {
    const bounds = image.getBoundingClientRect();
    return {
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
      naturalWidth: image.naturalWidth,
    };
  });
  // The post's own media fills the stage even below the preview size gate.
  expect(dimensions).toEqual({
    width: 1920,
    height: 1080,
    naturalWidth: 640,
  });
  const originalImage = await page.locator(".redditp__image").elementHandle();
  for (const [width, height] of [
    [360, 780],
    [390, 844],
    [393, 852],
    [412, 915],
    [1920, 1080],
    [2560, 1440],
  ]) {
    await page.setViewportSize({ width, height });
    const initialBounds = await originalImage.boundingBox();
    for (const action of [
      "Collapse bottom controls",
      "Expand bottom controls",
    ]) {
      await page.getByRole("button", { name: action }).click();
      expect(
        await originalImage.evaluate(
          (image) => image === document.querySelector(".redditp__image"),
        ),
      ).toBe(true);
      expect(await originalImage.boundingBox()).toEqual(initialBounds);
      await expect(page.locator(".redditp__image")).toHaveClass(
        /redditp__image--expand/,
      );
    }
  }
});

test("display settings preserve the auto timer and duration changes reschedule it", async ({
  page,
}) => {
  await page.clock.install({ time: new Date("2026-08-25T12:00:00Z") });
  await page.clock.pauseAt(new Date("2026-08-25T12:00:01Z"));
  await startPresentation(
    page,
    ["First", "Second", "Third"]
      .map(
        (title) =>
          `<div class="thing link" data-url="https://example.com/${title}"><a class="title">${title}</a></div>`,
      )
      .join(""),
  );
  await page.keyboard.press("a");
  await expect(
    page.getByRole("button", { name: "pause", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await page.clock.runFor(5000);
  await page.getByRole("button", { name: "Collapse bottom controls" }).click();
  await page.getByRole("button", { name: "Expand bottom controls" }).click();
  await page.clock.runFor(1100);
  await expect(page.locator(".redditp__title")).toHaveText("Second");
  await page
    .getByRole("button", { name: "Open presentation settings" })
    .click();
  await page.getByLabel("Seconds per slide").fill("2");
  await page.getByLabel("Seconds per slide").press("Enter");
  await page
    .getByRole("button", { name: "Close presentation settings" })
    .click();
  await page.clock.runFor(2100);
  await expect(page.locator(".redditp__title")).toHaveText("Third");
});

test("a large current Reddit link preview expands to the full stage", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const previewBase = "https://external-preview.redd.it/sandu-preview.jpeg";
  await page.route(`${previewBase}*`, async (route) => {
    await route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="680"></svg>',
    });
  });
  await startPresentation(
    page,
    `<shreddit-post post-title="Linked article" content-href="https://example.com/article" permalink="/r/ukraine/comments/1vrzyuh/post/">
      <img role="presentation" src="${previewBase}?width=640" srcset="${previewBase}?width=640 640w, ${previewBase}?width=1080 1080w" width="640" height="403">
      <img data-post-media-primary src="${previewBase}?width=640" srcset="${previewBase}?width=640 640w, ${previewBase}?width=1080 1080w" width="640" height="403" alt="Linked article">
    </shreddit-post>`,
  );

  const dimensions = await page.locator(".redditp__image").evaluate((image) => {
    const bounds = image.getBoundingClientRect();
    return {
      naturalWidth: image.naturalWidth,
      naturalHeight: image.naturalHeight,
      displayWidth: Math.round(bounds.width),
      displayHeight: Math.round(bounds.height),
    };
  });
  expect(dimensions).toEqual({
    naturalWidth: 1080,
    naturalHeight: 680,
    displayWidth: 1920,
    displayHeight: 1080,
  });
});

test("a subreddit link thumbnail upgrades to the direct post's large preview", async ({
  page,
}) => {
  const feedUrl = "https://www.reddit.com/r/ukraine/?redditp=1";
  const postUrl =
    "https://www.reddit.com/r/ukraine/comments/1vrzyuh/we_cannot_turn_our_backs_on_ukraine_sandu_on/";
  let detailRequests = 0;
  await page.route(postUrl, async (route) => {
    detailRequests += 1;
    await route.fulfill({
      contentType: "text/html",
      body: linkPreviewPostFixture,
    });
  });
  await page.route(feedUrl, (route) =>
    route.fulfill({ contentType: "text/html", body: linkPreviewFeedFixture }),
  );
  await page.route(
    /https:\/\/external-preview\.redd\.it\/sandu-grain-transit\.png.*/,
    async (route) => {
      const isThumbnail = new URL(route.request().url()).searchParams.has(
        "width",
      );
      const width = isThumbnail ? 320 : 1200;
      const height = isThumbnail ? 180 : 675;
      await route.fulfill({
        contentType: "image/svg+xml",
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"></svg>`,
      });
    },
  );

  await page.goto(feedUrl);
  await page.addStyleTag({ path: extensionStyles });
  await page.addScriptTag({ path: extensionScript });

  await expect(page.locator(".redditp__count")).toHaveText("1 / 1");
  await expect(page.getByRole("link", { name: "comments" })).toHaveAttribute(
    "href",
    postUrl,
  );
  await expect.poll(() => detailRequests).toBe(1);
  await expect(page.locator(".redditp__image")).toHaveAttribute(
    "src",
    "https://external-preview.redd.it/sandu-grain-transit.png?auto=webp",
  );
  const dimensions = await page.locator(".redditp__image").evaluate((image) => {
    const bounds = image.getBoundingClientRect();
    return {
      naturalWidth: image.naturalWidth,
      naturalHeight: image.naturalHeight,
      displayWidth: bounds.width,
      displayHeight: bounds.height,
    };
  });
  expect(detailRequests).toBe(1);
  expect(dimensions).toEqual({
    naturalWidth: 1200,
    naturalHeight: 675,
    displayWidth: 1280,
    displayHeight: 720,
  });
});

test("settings shortcut reference fits mobile and desktop screens", async ({
  page,
}, testInfo) => {
  await page.route("https://www.reddit.com/r/pics?redditp=1", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<div class="thing link" data-url="https://example.com/post"><a class="title">Shortcut help</a></div>',
    }),
  );
  await page.goto("https://www.reddit.com/r/pics?redditp=1");
  await page.addStyleTag({ path: extensionStyles });
  await page.addScriptTag({ path: extensionScript });
  await page
    .getByRole("button", { name: "Open presentation settings" })
    .click();
  const help = page.getByRole("region", { name: "Keyboard shortcuts" });
  await expect(help).toBeVisible();
  await expect(
    help.locator("dt").filter({ hasText: /^F$/ }).locator("+ dd"),
  ).toHaveText("Toggle fullscreen (if available)");
  await expect(
    help.locator("dt").filter({ hasText: /^G$/ }).locator("+ dd"),
  ).toHaveText("Skip gallery / next post");

  for (const [width, height] of [
    [360, 780],
    [390, 844],
    [393, 852],
    [412, 915],
    [1920, 1080],
    [2560, 1440],
    [360, 420],
  ]) {
    await page.setViewportSize({ width, height });
    await help.locator("p").scrollIntoViewIfNeeded();
    const bounds = await page
      .locator(".redditp__settings")
      .evaluate((panel) => {
        const rect = panel.getBoundingClientRect();
        return {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          overflow: panel.scrollWidth - panel.clientWidth,
        };
      });
    expect(bounds.left).toBeGreaterThanOrEqual(0);
    expect(bounds.top).toBeGreaterThanOrEqual(0);
    expect(bounds.right).toBeLessThanOrEqual(width);
    expect(bounds.bottom).toBeLessThanOrEqual(height);
    expect(bounds.overflow).toBe(0);
    await expect(help.locator("p")).toBeInViewport();
    await page.screenshot({
      path: testInfo.outputPath(`shortcuts-${width}x${height}.png`),
    });
    // Esc remains available even when the longer panel is scrolled, and the
    // next open must still allow mouse/touch users to reach the Done button.
    await page.keyboard.press("Escape");
    await expect(help).toBeHidden();
    await expect(
      page.getByRole("button", { name: "Open presentation settings" }),
    ).toBeFocused();
    await page
      .getByRole("button", { name: "Open presentation settings" })
      .click();
    await page
      .getByRole("button", { name: "Close presentation settings" })
      .click();
    await expect(help).toBeHidden();
    await page
      .getByRole("button", { name: "Open presentation settings" })
      .click();
  }
});

test("settings persist timing and visibility while compact controls stay reachable", async ({
  page,
}) => {
  await page.route("https://i.redd.it/settings*.jpg", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800"/>',
    }),
  );
  await page.route("https://www.reddit.com/settings-test", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<shreddit-post post-title="Settings post" content-href="https://i.redd.it/settings.jpg" permalink="/r/pics/comments/settings/post/"></shreddit-post><shreddit-post post-title="Second settings post" content-href="https://i.redd.it/settings-2.jpg" permalink="/r/pics/comments/settings2/post/"></shreddit-post>`,
    }),
  );
  await page.goto("https://www.reddit.com/settings-test");
  await page.addStyleTag({ path: extensionStyles });
  await page.addScriptTag({ path: extensionScript });
  const originalImage = await page.locator(".redditp__image").elementHandle();

  await page
    .getByRole("button", { name: "Open presentation settings" })
    .click();
  await page.getByLabel("Seconds per slide").press("ArrowRight");
  await expect(page.locator(".redditp__count")).toHaveText("1 / 2");
  await page.getByLabel("Seconds per slide").fill("1");
  await page.getByLabel("Seconds per slide").press("Enter");
  await page.getByLabel("Show the title panel").uncheck();
  await page.getByLabel("Show previous and next arrows").uncheck();
  await page.getByLabel("Let videos play at least once").uncheck();
  await page.getByLabel("Loop short videos until the timer ends").uncheck();
  await page
    .getByLabel("Show the close button (press Esc instead when hidden)")
    .uncheck();
  await expect(page.getByLabel("Show media and comments links")).toHaveCount(0);
  await expect(
    page.getByLabel("Show auto-play and sound controls"),
  ).toHaveCount(0);
  await expect(
    page.getByText(
      "Video slides also move on when the video ends. Settings are saved in this browser.",
    ),
  ).toHaveCount(0);
  const settingsColors = await page
    .locator(".redditp__settings")
    .evaluate((panel) => ({
      panel: getComputedStyle(panel).backgroundColor,
      row: getComputedStyle(panel.querySelector(".redditp__setting"))
        .backgroundColor,
      text: getComputedStyle(panel.querySelector(".redditp__setting")).color,
    }));
  expect(settingsColors).toEqual({
    panel: "rgb(23, 23, 23)",
    row: "rgb(43, 43, 43)",
    text: "rgb(255, 255, 255)",
  });
  await expect(page.getByLabel("Show the bottom panel")).toBeChecked();
  await page.getByLabel("Show the bottom panel").uncheck();
  expect(
    await originalImage.evaluate(
      (image) => image === document.querySelector(".redditp__image"),
    ),
  ).toBe(true);

  await expect(page.locator(".redditp__details")).toBeHidden();
  await expect(page.locator(".redditp__prev")).toBeHidden();
  await expect(page.locator(".redditp__close")).toBeHidden();
  await expect(page.locator(".redditp__controls")).toHaveClass(
    /redditp__controls--collapsed/,
  );
  await expect(
    page.getByRole("button", { name: "Open presentation settings" }),
  ).toBeHidden();

  await page
    .getByRole("button", { name: "Close presentation settings" })
    .click();
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.__redditpPresentation.toggle());
  const saved = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("redditpPresentationSettings")),
  );
  expect(saved.slideDurationSeconds).toBe(1);
  expect(saved.showControls).toBe(false);
  expect(saved.showClose).toBe(false);
  expect(saved.finishMediaOnce).toBe(false);
  expect(saved.loopShortMedia).toBe(false);

  await expect(page.locator(".redditp__controls")).toHaveClass(
    /redditp__controls--collapsed/,
  );
  await page.getByRole("button", { name: "Expand bottom controls" }).click();
  await page
    .getByRole("button", { name: "Open presentation settings" })
    .click();
  await expect(page.getByLabel("Seconds per slide")).toHaveValue("1");
  await expect(page.getByLabel("Show the title panel")).not.toBeChecked();
  await expect(
    page.getByLabel("Let videos play at least once"),
  ).not.toBeChecked();
  await expect(
    page.getByLabel("Loop short videos until the timer ends"),
  ).not.toBeChecked();

  await page
    .getByRole("button", { name: "Close presentation settings" })
    .click();
  await page.getByRole("button", { name: "auto" }).click();
  await expect(page.locator(".redditp__title")).toHaveText(
    "Second settings post",
    { timeout: 2500 },
  );
});

test("one close click cancels a direct post that is still preparing video", async ({
  page,
}) => {
  const postUrl =
    "https://www.reddit.com/r/test/comments/slowclose/preparing_video/?redditp=1";
  await page.route(postUrl, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<shreddit-post id="t3_slowclose" post-title="Preparing video" content-href="https://v.redd.it/slowclose" permalink="/r/test/comments/slowclose/preparing_video/"><shreddit-player preview="https://v.redd.it/slowclose/CMAF_96.mp4"><video></video></shreddit-player></shreddit-post>`,
    }),
  );
  await page.goto(postUrl);
  await page.addStyleTag({ path: extensionStyles });
  await page.addScriptTag({ path: extensionScript });
  await expect(page.locator("#redditp-presentation")).toBeVisible();

  await page.getByRole("button", { name: "Close presentation mode" }).click();

  await expect(page.locator("#redditp-presentation")).toBeHidden();
  await page.waitForTimeout(4500);
  await expect(page.locator("#redditp-presentation")).toBeHidden();
});

test("a new extension instance retires a stale overlay and recovers its live video", async ({
  page,
}) => {
  await startPresentation(page, staleVideoOverlayFixture);

  await expect(page.locator("#redditp-presentation")).toHaveCount(1);
  await expect(page.locator(".redditp__title")).toHaveText(
    "Streamer gets knocked out after threatening to slap Tiki Ghosn",
  );
  await expect(page.locator(".redditp__video")).toHaveAttribute(
    "src",
    "blob:https://www.reddit.com/sanitized-live-video",
  );
  await expect(page.locator(".redditp__link-card")).toHaveCount(0);

  await page.getByRole("button", { name: "Close presentation mode" }).click();
  await expect(page.locator("#redditp-presentation")).toBeHidden();
  await expect(page.locator("shreddit-player > #stale-live-video")).toHaveCount(
    1,
  );
});

test("redditp brand opens the extension README on GitHub", async ({ page }) => {
  await startPresentation(
    page,
    `<shreddit-post post-title="Brand link" content-href="https://i.redd.it/brand.jpg" permalink="/r/pics/comments/brand/post/"></shreddit-post>`,
  );

  await expect(page.getByRole("link", { name: "redditp" })).toHaveAttribute(
    "href",
    "https://github.com/ubershmekel/redditp/blob/main/browser-extension/README.md",
  );
});

test("injecting the extension action again toggles presentation mode", async ({
  page,
}) => {
  await startPresentation(
    page,
    `<article><h2>Post in a user feed</h2><a href="/r/test/comments/xyz/post/">Comments</a></article>`,
  );
  await expect(page.locator("#redditp-presentation")).toBeVisible();

  await page.addScriptTag({ path: extensionScript });
  await expect(page.locator("#redditp-presentation")).toBeHidden();

  await page.addScriptTag({ path: extensionScript });
  await expect(page.locator("#redditp-presentation")).toBeVisible();
});

test("a thumbnail-only search result upgrades again after reopening", async ({
  page,
}) => {
  const postUrl = "https://www.reddit.com/r/test/comments/reopen/clip/";
  const thumbnailUrl = "https://external-preview.redd.it/reopen-thumb.png";
  const previewUrl = "https://v.redd.it/reopen123/DASH_480.mp4";
  await page.route(thumbnailUrl, async (route) => {
    await route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"></svg>',
    });
  });
  await page.route(postUrl, async (route) => {
    await route.fulfill({
      contentType: "text/html",
      body: `<shreddit-post id="t3_reopen" post-title="Reopened clip" post-type="video" content-href="https://v.redd.it/reopen123" permalink="/r/test/comments/reopen/clip/"><shreddit-player src="https://v.redd.it/reopen123/HLSPlaylist.m3u8" preview="${previewUrl}" poster="${thumbnailUrl}"></shreddit-player></shreddit-post>`,
    });
  });
  await page.route(previewUrl, async (route) => {
    await route.abort();
  });
  await startPresentation(
    page,
    `<search-telemetry-tracker data-faceplate-tracking-context='{"post":{"id":"t3_reopen","title":"Reopened clip"},"subreddit":{"name":"test"}}'><div data-testid="search-post-unit"><h2><a href="${postUrl}">Reopened clip</a></h2><a href="${postUrl}" aria-label="Reopened clip thumbnail image"><faceplate-img data-testid="search_post_thumbnail" src="${thumbnailUrl}" alt="Reopened clip"></faceplate-img></a></div></search-telemetry-tracker>`,
  );
  await expect(page.locator(".redditp__video")).toHaveAttribute(
    "src",
    previewUrl,
  );

  await page.keyboard.press("Escape");
  await expect(page.locator("#redditp-presentation")).toBeHidden();
  await page.evaluate(() => window.__redditpPresentation.toggle());
  await expect(page.locator("#redditp-presentation")).toBeVisible();

  await expect(page.locator(".redditp__video")).toHaveAttribute(
    "src",
    previewUrl,
  );
});

test("browser shortcuts such as Ctrl+F are not swallowed", async ({ page }) => {
  await startPresentation(
    page,
    `<div class="thing link" data-url="https://i.redd.it/one.jpg" data-permalink="/r/pics/comments/one/a/"><a class="title" href="https://i.redd.it/one.jpg">Only post</a></div>`,
  );
  await expect(page.locator("#redditp-presentation")).toBeVisible();

  const prevented = await page.evaluate(() =>
    ["f", "m", "g"].map((key) => {
      const event = new KeyboardEvent("keydown", {
        key,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      document.dispatchEvent(event);
      return event.defaultPrevented;
    }),
  );
  expect(prevented).toEqual([false, false, false]);

  // The unmodified key still works.
  await page.keyboard.press("m");
  await expect(
    page.locator(".redditp__button", { hasText: "sound on" }),
  ).toBeVisible();
});

test("the M sound setting is remembered for the next presentation", async ({
  page,
}) => {
  // Settings storage needs a real origin, not setContent's about:blank.
  await page.route("https://www.reddit.com/sound-setting-test", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<div class="thing link" data-url="https://example.com/story" data-permalink="/r/news/comments/one/a/"><a class="title">Only post</a></div>`,
    }),
  );
  async function openPresentation() {
    await page.goto("https://www.reddit.com/sound-setting-test");
    await page.addStyleTag({ path: extensionStyles });
    await page.addScriptTag({ path: extensionScript });
  }
  await openPresentation();
  await expect(
    page.locator(".redditp__button", { hasText: "sound off" }),
  ).toBeVisible();

  await page.keyboard.press("m");
  await expect(
    page.locator(".redditp__button", { hasText: "sound on" }),
  ).toBeVisible();
  const saved = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("redditpPresentationSettings")),
  );
  expect(saved.sound).toBe(true);

  // A fresh content script, as on the next page load, reads it back.
  await openPresentation();
  await expect(
    page.locator(".redditp__button", { hasText: "sound on" }),
  ).toBeVisible();
});

test("a saved legacy controlsCollapsed setting becomes showControls", async ({
  page,
}) => {
  await page.route("https://www.reddit.com/legacy-setting-test", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<div class="thing link" data-url="https://example.com/story" data-permalink="/r/news/comments/one/a/"><a class="title">Only post</a></div>`,
    }),
  );
  await page.goto("https://www.reddit.com/legacy-setting-test");
  await page.evaluate(() =>
    localStorage.setItem(
      "redditpPresentationSettings",
      JSON.stringify({ controlsCollapsed: true }),
    ),
  );
  await page.addStyleTag({ path: extensionStyles });
  await page.addScriptTag({ path: extensionScript });
  await expect(page.locator(".redditp__controls")).toHaveClass(
    /redditp__controls--collapsed/,
  );

  await page.keyboard.press("p");
  const saved = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("redditpPresentationSettings")),
  );
  expect(saved.showControls).toBe(true);
  expect(saved).not.toHaveProperty("controlsCollapsed");
});

test("T hides and shows the title panel", async ({ page }) => {
  await startPresentation(
    page,
    `<div class="thing link" data-url="https://example.com/story" data-permalink="/r/news/comments/one/a/"><a class="title">Only post</a></div>`,
  );
  await expect(page.locator(".redditp__details")).toBeVisible();

  await page.keyboard.press("t");
  await expect(page.locator(".redditp__details")).toBeHidden();

  await page.keyboard.press("T");
  await expect(page.locator(".redditp__details")).toBeVisible();
});

test("P toggles the bottom controls and C opens comments", async ({ page }) => {
  await page
    .context()
    .route("https://www.reddit.com/r/news/comments/one/a/", (route) =>
      route.fulfill({ contentType: "text/html", body: "comments page" }),
    );
  await startPresentation(
    page,
    `<div class="thing link" data-url="https://example.com/story" data-permalink="https://www.reddit.com/r/news/comments/one/a/"><a class="title">Only post</a></div>`,
  );
  const controls = page.locator(".redditp__controls");
  await expect(controls).not.toHaveClass(/redditp__controls--collapsed/);

  await page.keyboard.press("p");
  await expect(controls).toHaveClass(/redditp__controls--collapsed/);
  await page.keyboard.press("p");
  await expect(controls).not.toHaveClass(/redditp__controls--collapsed/);

  const [commentsPage] = await Promise.all([
    page.context().waitForEvent("page"),
    page.keyboard.press("c"),
  ]);
  await commentsPage.waitForLoadState();
  expect(commentsPage.url()).toBe(
    "https://www.reddit.com/r/news/comments/one/a/",
  );
  await expect(page.locator("#redditp-presentation")).toBeVisible();
});

for (const scenario of [
  { name: "finishes a long first pass", duration: 20, waits: true },
  {
    name: "allows clicking next while waiting",
    duration: 20,
    waits: true,
    skip: "mouse",
  },
  {
    name: "allows swiping next while waiting",
    duration: 20,
    waits: true,
    skip: "touch",
  },
  { name: "loops a short clip until the timer", duration: 2, short: true },
  {
    name: "advances after a short clip when looping is off",
    duration: 2,
    short: true,
    loop: false,
  },
  {
    name: "keeps the slide timer when playback settings change",
    duration: 2,
    short: true,
    toggleMidway: true,
  },
  { name: "uses the timer when finishing is off", duration: 20, finish: false },
  { name: "uses the timer for unknown duration", duration: NaN },
  { name: "uses the timer for paused media", duration: 20, paused: true },
  { name: "uses the timer for failed media", duration: 20, error: true },
  {
    name: "advances a video paused after the timer",
    duration: 20,
    waits: true,
    stop: "pause",
  },
  {
    name: "advances a video stalled after the timer",
    duration: 20,
    waits: true,
    stop: "stall",
  },
  {
    name: "advances a video that fails after the timer",
    duration: 20,
    waits: true,
    stop: "error",
  },
  {
    name: "keeps waiting when a paused video resumes",
    duration: 20,
    waits: true,
    stop: "resume",
  },
  {
    name: "advances when finishing is turned off while waiting",
    duration: 20,
    waits: true,
    stop: "finish-off",
  },
  {
    name: "counts a pass watched before auto starts",
    duration: 20,
    watchedInManual: true,
  },
]) {
  test(`video auto-advance ${scenario.name}`, async ({ page }) => {
    await page.clock.install({ time: new Date("2026-10-16T12:00:00Z") });
    await page.clock.pauseAt(new Date("2026-10-16T12:00:01Z"));
    await startPresentation(
      page,
      `<div class="thing link" data-url="https://v.redd.it/adaptive" data-permalink="/r/videos/comments/one/clip/">
        <a class="title">Clip</a><div id="native-player"><video id="timed-video" muted></video></div>
      </div><div class="thing link" data-url="https://example.com/story"><a class="title">Next story</a></div>`,
      async () => {
        await page.evaluate(({ duration, paused, error }) => {
          const video = document.querySelector("video");
          video.src = URL.createObjectURL(
            new Blob(["test"], { type: "video/mp4" }),
          );
          // Scenarios change these mid-slide through setMedia.
          const media = (window.redditpTestMedia = {
            paused: Boolean(paused),
            readyState: 4,
            error: error ? { code: 2 } : null,
          });
          Object.defineProperties(video, {
            duration: { get: () => duration },
            paused: { get: () => media.paused },
            readyState: { get: () => media.readyState },
            error: { get: () => media.error },
            currentTime: { writable: true, value: 1 },
          });
          video.play = () => Promise.resolve();
          video.pause = () => {};
        }, scenario);
      },
    );
    const setMedia = (changes, eventType) =>
      page.evaluate(
        ({ changes, eventType }) => {
          Object.assign(window.redditpTestMedia, changes);
          document
            .querySelector(".redditp__video")
            .dispatchEvent(new Event(eventType));
        },
        { changes, eventType },
      );
    const title = page.locator(".redditp__title");
    const video = page.locator(".redditp__video");
    const openSettings = page.getByRole("button", {
      name: "Open presentation settings",
    });
    const closeSettings = page.getByRole("button", {
      name: "Close presentation settings",
    });
    const finishBox = page.getByLabel("Let videos play at least once");
    const loopBox = page.getByLabel("Loop short videos until the timer ends");
    await expect(video).toBeVisible();
    await openSettings.click();
    await expect(finishBox).toBeChecked();
    await expect(loopBox).toBeChecked();
    if (scenario.finish === false) await finishBox.uncheck();
    if (scenario.loop === false) await loopBox.uncheck();
    await closeSettings.click();
    if (scenario.watchedInManual) {
      // Manual mode loops the video, so only its wrap to the start shows
      // that the first pass is done.
      await expect(video).toHaveJSProperty("loop", true);
      await page.evaluate(() => {
        const media = document.querySelector(".redditp__video");
        media.currentTime = 19.8;
        media.dispatchEvent(new Event("timeupdate"));
        media.currentTime = 0.2;
        media.dispatchEvent(new Event("timeupdate"));
      });
    }
    await page.keyboard.press("a");
    if (scenario.short) {
      await page.clock.runFor(2000);
      await video.dispatchEvent("ended");
      if (scenario.loop === false) {
        await expect(title).toHaveText("Next story");
        return;
      }
      await expect(title).toHaveText("Clip");
      await expect(video).toHaveJSProperty("loop", true);
      if (scenario.toggleMidway) {
        await openSettings.click();
        await loopBox.uncheck();
        await expect(video).toHaveJSProperty("loop", false);
        await loopBox.check();
        await closeSettings.click();
        await expect(video).toHaveJSProperty("loop", true);
      }
      await page.clock.runFor(4100);
    } else {
      await page.clock.runFor(6100);
    }
    if (scenario.waits) {
      await expect(title).toHaveText("Clip");
      if (scenario.stop) {
        if (scenario.stop === "pause") {
          await setMedia({ paused: true }, "pause");
        } else if (scenario.stop === "stall") {
          await setMedia({ readyState: 2 }, "waiting");
        } else if (scenario.stop === "error") {
          await setMedia({ error: { code: 2 } }, "error");
        } else if (scenario.stop === "resume") {
          await setMedia({ paused: true }, "pause");
          await setMedia({ paused: false }, "play");
        } else {
          await openSettings.click();
          await finishBox.uncheck();
          await closeSettings.click();
        }
        // A stop gets one more slide timer, not an immediate jump.
        await expect(title).toHaveText("Clip");
        await page.clock.runFor(6100);
        if (scenario.stop === "resume") {
          await expect(title).toHaveText("Clip");
          await video.dispatchEvent("ended");
        }
      } else if (scenario.skip === "mouse") {
        await page.locator(".redditp__next").click();
      } else if (scenario.skip === "touch") {
        const root = page.locator("#redditp-presentation");
        await root.dispatchEvent("pointerdown", {
          pointerId: 1,
          pointerType: "touch",
          clientX: 300,
          clientY: 200,
        });
        await root.dispatchEvent("pointerup", {
          pointerId: 1,
          pointerType: "touch",
          clientX: 100,
          clientY: 200,
        });
      } else {
        await video.dispatchEvent("ended");
      }
    }
    await expect(title).toHaveText("Next story");
    await expect(
      page.locator("#native-player > #timed-video"),
    ).toHaveJSProperty("loop", false);
    // A restored video's events must not advance the new slide.
    await page.locator("#timed-video").dispatchEvent("ended");
    await expect(title).toHaveText("Next story");
  });
}

test("auto-advance keeps moving when a video slide fails to load", async ({
  page,
}) => {
  await page.route("https://v.redd.it/broken/DASH_480.mp4", async (route) => {
    await route.abort();
  });
  await page.route("https://i.redd.it/second.jpg", async (route) => {
    await route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"></svg>',
    });
  });
  await startPresentation(
    page,
    `<div class="thing link" data-url="https://v.redd.it/broken/DASH_480.mp4" data-permalink="/r/v/comments/one/a/"><a class="title" href="https://v.redd.it/broken/DASH_480.mp4">Broken video</a></div>
     <div class="thing link" data-url="https://i.redd.it/second.jpg" data-permalink="/r/pics/comments/two/b/"><a class="title" href="https://i.redd.it/second.jpg">Second post</a></div>`,
  );
  await expect(page.locator(".redditp__title")).toHaveText("Broken video");
  await expect(page.locator(".redditp__link-icon")).toHaveText(
    "Image unavailable",
  );

  await page.locator(".redditp__button", { hasText: "auto" }).click();
  await expect(page.locator(".redditp__title")).toHaveText("Second post", {
    timeout: 9000,
  });
});

test("Tab cycles focus inside the presentation instead of the page behind it", async ({
  page,
}) => {
  await startPresentation(
    page,
    `<div class="thing link" data-url="https://i.redd.it/one.jpg" data-permalink="/r/pics/comments/one/a/"><a class="title" href="https://i.redd.it/one.jpg">Only post</a></div>
     <a id="behind" href="https://www.reddit.com/r/all/">A link on the Reddit page</a>`,
  );
  await expect(page.locator("#redditp-presentation")).toBeVisible();

  for (let press = 0; press < 12; press += 1) {
    await page.keyboard.press("Tab");
    const insideDialog = await page.evaluate(() =>
      Boolean(document.activeElement?.closest("#redditp-presentation")),
    );
    expect(insideDialog).toBe(true);
  }
});

function filterPost(id, title, url) {
  return `<div class="thing link" data-fullname="t3_${id}" data-url="${url}" data-permalink="/r/test/comments/${id}/post/"><a class="title">${title}</a></div>`;
}

async function toggleSettings(page, labels) {
  await page
    .getByRole("button", { name: "Open presentation settings" })
    .click();
  for (const label of labels) await page.getByLabel(label).click();
  await page
    .getByRole("button", { name: "Close presentation settings" })
    .click();
}

test("post type filters skip images, videos, text, and galleries", async ({
  page,
}) => {
  await page.route("https://preview.redd.it/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"/>',
    }),
  );
  await page.route("https://i.redd.it/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"/>',
    }),
  );
  await page.route("https://example.com/**", (route) => route.abort());
  await page.route("https://www.reddit.com/filter-test", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: [
        filterPost("img", "Image post", "https://i.redd.it/filter.jpg"),
        filterPost("vid", "Video post", "https://example.com/clip.mp4"),
        filterPost("txt", "Link post", "https://example.com/article"),
        oldGalleryPost(),
        filterPost("vid2", "Last video", "https://example.com/last.mp4"),
      ].join(""),
    }),
  );
  await page.goto("https://www.reddit.com/filter-test");
  await page.addStyleTag({ path: extensionStyles });
  await page.addScriptTag({ path: extensionScript });
  await expect(page.locator(".redditp__count")).toHaveText("1 / 5");

  // Hiding the current image moves on to the next post that is shown, and
  // gallery images count as images.
  await toggleSettings(page, ["Skip image posts"]);
  await expect(page.locator(".redditp__title")).toHaveText("Video post");
  await expect(page.locator(".redditp__count")).toHaveText("1 / 3");

  // Hiding other posts keeps the current slide without rendering it again.
  // The aborted video has fallen back to its card by now.
  const slideContent = page.locator(".redditp__media .redditp__link-card");
  await expect(slideContent).toBeVisible();
  const shownContent = await slideContent.elementHandle();
  await toggleSettings(page, ["Skip text and link-only posts"]);
  await expect(page.locator(".redditp__count")).toHaveText("1 / 2");
  expect(
    await shownContent.evaluate(
      (element) => element === document.querySelector(".redditp__media > *"),
    ),
  ).toBe(true);
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__title")).toHaveText("Last video");
  // The last post also starts loading more, which the count mentions.
  await expect(page.locator(".redditp__count")).toHaveText(/^2 \/ 2/);

  await toggleSettings(page, [
    "Skip image posts",
    "Skip text and link-only posts",
    "Show only the first slide of a gallery",
  ]);
  await expect(page.locator(".redditp__count")).toHaveText(/^5 \/ 5/);
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator(".redditp__title")).toHaveText("Apple pie gallery");
  await expect(page.locator(".redditp__gallery")).toHaveText("(1/5)");
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator(".redditp__title")).toHaveText("Link post");

  await toggleSettings(page, ["Skip galleries", "Skip video posts"]);
  await expect(page.locator(".redditp__count")).toHaveText(/^2 \/ 2/);
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator(".redditp__title")).toHaveText("Image post");

  const saved = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("redditpPresentationSettings")),
  );
  expect(saved).toMatchObject({
    skipImages: false,
    skipVideos: true,
    skipText: false,
    skipGalleries: true,
    galleryFirstOnly: true,
  });
});

test("a feed with no matching posts keeps loading and keeps settings reachable", async ({
  page,
}) => {
  await page.route("https://i.redd.it/**", (route) => route.abort());
  await page.route("https://example.com/**", (route) => route.abort());
  await page.route("https://www.reddit.com/filter-feed", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<shreddit-post id="t3_pic" post-title="Only a picture" content-href="https://i.redd.it/only.jpg" permalink="/r/pics/comments/pic/post/"></shreddit-post>
        <div style="height: 4000px"></div>`,
    }),
  );
  await page.goto("https://www.reddit.com/filter-feed");
  await page.evaluate(() =>
    localStorage.setItem(
      "redditpPresentationSettings",
      JSON.stringify({ skipImages: true }),
    ),
  );
  await page.addStyleTag({ path: extensionStyles });
  await page.addScriptTag({ path: extensionScript });

  await expect(page.locator(".redditp__empty h2")).toHaveText(
    "No posts match your filters",
  );
  await expect(page.locator(".redditp__count")).toHaveText(
    "0 posts · loading more",
  );
  await expect(page.locator(".redditp__empty p")).toHaveText(
    "Your filters hide the 1 post loaded so far. Looking further down the feed…",
  );
  await expect(
    page.getByRole("button", { name: "Open presentation settings" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Remove all filters" }),
  ).toBeVisible();

  // Posts that are still filtered out restart the wait for a match.
  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      "beforeend",
      `<shreddit-post id="t3_pic2" post-title="Another picture" content-href="https://i.redd.it/another.jpg" permalink="/r/pics/comments/pic2/post/"></shreddit-post>`,
    );
  });
  await expect(page.locator(".redditp__empty p")).toContainText(
    "hide all 2 posts loaded",
  );
  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      "beforeend",
      `<shreddit-post id="t3_clip" post-title="Matching video" content-href="https://example.com/match.mp4" permalink="/r/videos/comments/clip/post/"></shreddit-post>`,
    );
  });
  await expect(page.locator(".redditp__title")).toHaveText("Matching video");
  await expect(page.locator(".redditp__empty")).toBeHidden();

  await toggleSettings(page, ["Skip image posts"]);
  await expect(page.locator(".redditp__title")).toHaveText("Matching video");
  await expect(page.locator(".redditp__count")).toHaveText(/^3 \/ 3/);
});

test("Remove all filters shows the posts the filters were hiding", async ({
  page,
}) => {
  await page.route("https://i.redd.it/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"/>',
    }),
  );
  await page.route("https://www.reddit.com/filter-clear", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<shreddit-post id="t3_a" post-title="First hidden picture" content-href="https://i.redd.it/a.jpg" permalink="/r/pics/comments/a/post/"></shreddit-post>
        <shreddit-post id="t3_b" post-title="Second hidden picture" content-href="https://i.redd.it/b.jpg" permalink="/r/pics/comments/b/post/"></shreddit-post>`,
    }),
  );
  await page.goto("https://www.reddit.com/filter-clear");
  await page.evaluate(() =>
    localStorage.setItem(
      "redditpPresentationSettings",
      JSON.stringify({ skipImages: true, skipGalleries: true }),
    ),
  );
  await page.addStyleTag({ path: extensionStyles });
  await page.addScriptTag({ path: extensionScript });
  await expect(page.locator(".redditp__empty p")).toContainText(
    "Your filters hide all 2 posts loaded so far.",
  );

  await page.getByRole("button", { name: "Remove all filters" }).click();
  await expect(page.locator(".redditp__title")).toHaveText(
    "First hidden picture",
  );
  await expect(page.locator(".redditp__count")).toHaveText("1 / 2");
  await expect(page.locator(".redditp__empty")).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Open presentation settings" }),
  ).toBeFocused();
  const saved = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("redditpPresentationSettings")),
  );
  expect(saved).toMatchObject({
    skipImages: false,
    skipVideos: false,
    skipText: false,
    skipGalleries: false,
    galleryFirstOnly: false,
  });
});

test("post type filters do not hide a single post the viewer opened", async ({
  page,
}) => {
  await page.route("https://i.redd.it/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"/>',
    }),
  );
  const post = "https://www.reddit.com/r/pics/comments/single/post/";
  await page.route(post, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<shreddit-post id="t3_single" post-title="Opened picture" content-href="https://i.redd.it/single.jpg" permalink="/r/pics/comments/single/post/"></shreddit-post>`,
    }),
  );
  await page.goto(post);
  await page.evaluate(() =>
    localStorage.setItem(
      "redditpPresentationSettings",
      JSON.stringify({ skipImages: true }),
    ),
  );
  await page.addStyleTag({ path: extensionStyles });
  await page.addScriptTag({ path: extensionScript });
  await expect(page.locator(".redditp__title")).toHaveText("Opened picture");
  await expect(page.locator(".redditp__image")).toBeVisible();
});

test("next looks further down the feed after filtered loading gives up", async ({
  page,
}) => {
  await page.route("https://i.redd.it/**", (route) => route.abort());
  await page.route("https://example.com/**", (route) => route.abort());
  await page.route("https://www.reddit.com/filter-retry", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<shreddit-post id="t3_pic" post-title="Only a picture" content-href="https://i.redd.it/only.jpg" permalink="/r/pics/comments/pic/post/"></shreddit-post>`,
    }),
  );
  await page.goto("https://www.reddit.com/filter-retry");
  await page.evaluate(() =>
    localStorage.setItem(
      "redditpPresentationSettings",
      JSON.stringify({ skipImages: true }),
    ),
  );
  await page.addStyleTag({ path: extensionStyles });
  await page.addScriptTag({ path: extensionScript });

  // Twenty idle scrolls later, loading stops and says how to look again.
  await expect(page.locator(".redditp__empty p")).toHaveText(
    "Your filters hide the 1 post loaded so far. Press → or swipe to look further down the feed, or change the filters.",
  );
  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      "beforeend",
      `<shreddit-post id="t3_clip" post-title="Later video" content-href="https://example.com/later.mp4" permalink="/r/videos/comments/clip/post/"></shreddit-post>`,
    );
  });
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".redditp__title")).toHaveText("Later video");
});

test("auto-advance starts once a filtered feed loads a second slide", async ({
  page,
}) => {
  await page.route("https://i.redd.it/**", (route) => route.abort());
  await page.route("https://example.com/**", (route) => route.abort());
  await page.route("https://www.reddit.com/filter-auto", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<shreddit-post id="t3_pic" post-title="Hidden picture" content-href="https://i.redd.it/hidden.jpg" permalink="/r/pics/comments/pic/post/"></shreddit-post>
        <shreddit-post id="t3_first" post-title="First article" content-href="https://example.com/first" permalink="/r/news/comments/first/post/"></shreddit-post>`,
    }),
  );
  await page.goto("https://www.reddit.com/filter-auto");
  await page.evaluate(() =>
    localStorage.setItem(
      "redditpPresentationSettings",
      JSON.stringify({ skipImages: true, slideDurationSeconds: 1 }),
    ),
  );
  await page.addStyleTag({ path: extensionStyles });
  await page.addScriptTag({ path: extensionScript });
  await expect(page.locator(".redditp__title")).toHaveText("First article");
  await page.keyboard.press("a");

  // The lone slide armed no timer; the slide loaded after it must.
  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      "beforeend",
      `<shreddit-post id="t3_second" post-title="Second article" content-href="https://example.com/second" permalink="/r/news/comments/second/post/"></shreddit-post>`,
    );
  });
  await expect(page.locator(".redditp__count")).toHaveText(/^1 \/ 2/);
  await expect(page.locator(".redditp__title")).toHaveText("Second article");
});
