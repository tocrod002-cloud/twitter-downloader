
const X_HOSTS = new Set([
  'x.com', 'www.x.com', 'twitter.com',
  'www.twitter.com', 'mobile.twitter.com', 'm.twitter.com'
]);

const MEDIA_HOSTS = new Set(['video.twimg.com', 'pbs.twimg.com']);

const APP_USER_AGENT =
  'XMediaDownloader/1.3 (+https://github.com/tocrod002-cloud/twitter-downloader)';

// 每個上游來源最多等待 3.2 秒。
const UPSTREAM_TIMEOUT_MS = 3200;

// VX 先成功時，保留 700ms 給 Fx 回傳較完整的 MP4 畫質清單。
const QUALITY_GRACE_MS = 700;

// 備援成功後，給主要來源一點點優先機會。
const FALLBACK_GRACE_MS = 200;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const number = value => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders
    }
  });
}

function parsePostLink(raw) {
  const text = String(raw || '').trim();

  if (!text || text.length > 2048) {
    throw new Error('請貼上完整的 X 帖子連結');
  }

  let url;

  try {
    url = new URL(
      /^https?:\/\//i.test(text)
        ? text
        : `https://${text}`
    );
  } catch {
    throw new Error('連結格式不正確');
  }

  if (
    !['https:', 'http:'].includes(url.protocol) ||
    !X_HOSTS.has(url.hostname.toLowerCase())
  ) {
    throw new Error('只支援 x.com 或 twitter.com 帖子連結');
  }

  const match = url.pathname.match(
    /^\/([^/]+)\/(?:status|statuses)\/(\d+)(?:\/|$)/
  );

  if (!match) {
    throw new Error('找不到帖子 ID，請複製完整帖子連結');
  }

  return {
    handle: match[1],
    id: match[2],
    url: url.toString()
  };
}

function mediaUrl(raw, expectedHost = '') {
  try {
    const u = new URL(raw);

    return (
      u.protocol === 'https:' &&
      MEDIA_HOSTS.has(u.hostname) &&
      (!expectedHost || u.hostname === expectedHost)
    ) ? u : null;
  } catch {
    return null;
  }
}

function originalPhoto(raw) {
  const u = mediaUrl(raw, 'pbs.twimg.com');

  if (!u) return null;

  u.pathname = u.pathname.replace(
    /:(?:thumb|small|medium|large|4096x4096)$/i,
    ':orig'
  );

  if (!/:orig$/i.test(u.pathname)) {
    u.searchParams.set('name', 'orig');
  } else {
    u.searchParams.delete('name');
  }

  return u.href;
}

function photoFormat(raw, proposed = '') {
  const allowed = ['jpg', 'jpeg', 'png', 'webp'];
  const p = String(proposed || '').toLowerCase();

  if (allowed.includes(p)) {
    return p === 'jpeg' ? 'jpg' : p;
  }

  try {
    const u = new URL(raw);
    const q = (u.searchParams.get('format') || '').toLowerCase();

    if (allowed.includes(q)) {
      return q === 'jpeg' ? 'jpg' : q;
    }

    const path = u.pathname.match(
      /\.(jpg|jpeg|png|webp)(?::|$)/i
    )?.[1]?.toLowerCase();

    return path === 'jpeg' ? 'jpg' : (path || 'jpg');
  } catch {
    return 'jpg';
  }
}

function inferDimensions(item) {
  let width = number(item?.width);
  let height = number(item?.height);

  if (!width || !height) {
    try {
      const u = new URL(item?.url || '');

      const m = u.pathname.match(
        /\/(\d{2,5})x(\d{2,5})(?:\/|$)/i
      );

      if (m) {
        width = Number(m[1]);
        height = Number(m[2]);
      }
    } catch {}
  }

  return { width, height };
}

function isMp4(item) {
  const u = mediaUrl(
    item?.url,
    'video.twimg.com'
  );

  if (!u || !u.pathname.toLowerCase().endsWith('.mp4')) {
    return false;
  }

  const c = String(
    item.container || ''
  ).toLowerCase();

  return (
    c === '' ||
    c === 'mp4' ||
    c === 'video/mp4'
  );
}

// 最高解析度優先，其次比較 bitrate 和檔案大小。
function bestMP4(item) {
  const candidates = new Map();

  const formats = Array.isArray(item?.formats)
    ? item.formats
    : [];

  for (const f of formats) {
    if (!isMp4(f)) continue;

    const d = inferDimensions(f);

    candidates.set(f.url, {
      url: f.url,
      width: d.width,
      height: d.height,
      bitrate: number(f.bitrate),
      size: number(f.size)
    });
  }

  if (isMp4(item)) {
    const d = inferDimensions(item);
    const old = candidates.get(item.url);

    if (!old) {
      candidates.set(item.url, {
        url: item.url,
        width: d.width,
        height: d.height,
        bitrate: number(item.bitrate),
        size: number(item.size || item.filesize)
      });
    } else {
      old.width ||= d.width;
      old.height ||= d.height;
      old.bitrate ||= number(item.bitrate);
      old.size ||= number(item.size || item.filesize);
    }
  }

  const list = [...candidates.values()];

  list.sort((a, b) =>
    (b.width * b.height) - (a.width * a.height) ||
    b.bitrate - a.bitrate ||
    b.size - a.size
  );

  if (!list.length) return null;

  const best = list[0];

  return {
    ...best,
    quality:
      list.length > 1 &&
      list.every(v => v.width && v.height)
        ? 'listed'
        : 'partial',
    optionsCount: list.length
  };
}

function fromFx(status) {
  const m = status?.media || {};

  const all =
    Array.isArray(m.all) && m.all.length
      ? m.all
      : [
          ...(Array.isArray(m.photos) ? m.photos : []),
          ...(Array.isArray(m.videos) ? m.videos : [])
        ];

  const out = [];
  const seen = new Set();

  let p = 0;
  let v = 0;

  for (const item of all) {
    if (!item || typeof item !== 'object') continue;

    const type = String(item.type || '').toLowerCase();

    if (type === 'photo' || type === 'image') {
      const url = originalPhoto(item.url);

      if (!url || seen.has(url)) continue;

      seen.add(url);

      out.push({
        type: 'photo',
        label: `相片 ${++p}`,
        url,
        preview: item.url || url,
        width: number(item.width),
        height: number(item.height),
        format: photoFormat(url, item.format),
        quality: 'original'
      });

    } else if (
      ['video', 'gif', 'animated_gif'].includes(type)
    ) {
      const best = bestMP4(item);

      if (!best || seen.has(best.url)) continue;

      seen.add(best.url);

      out.push({
        type: type === 'video' ? 'video' : 'gif',
        label: `${type === 'video' ? '影片' : 'GIF'} ${++v}`,
        url: best.url,
        preview:
          item.thumbnail_url ||
          item.preview_image_url ||
          item.poster ||
          '',
        width: best.width || number(item.width) || null,
        height: best.height || number(item.height) || null,
        bitrate: best.bitrate || null,
        format: 'mp4',
        quality: best.quality,
        optionsCount: best.optionsCount
      });

    } else if (type === 'mosaic_photo') {
      const raw =
        item.formats?.jpeg ||
        item.formats?.webp;

      const url = originalPhoto(raw);

      if (!url || seen.has(url)) continue;

      seen.add(url);

      out.push({
        type: 'photo',
        label: `拼圖 ${++p}`,
        url,
        preview: raw,
        width: number(item.width),
        height: number(item.height),
        format: photoFormat(url),
        quality: 'mosaic'
      });
    }
  }

  return out;
}

function fromVx(data) {
  const entries =
    Array.isArray(data?.media_extended) &&
    data.media_extended.length
      ? data.media_extended
      : (
          Array.isArray(data?.mediaURLs)
            ? data.mediaURLs.map(url => ({ url }))
            : []
        );

  const out = [];
  const seen = new Set();

  let p = 0;
  let v = 0;

  for (const item of entries) {
    const u = mediaUrl(item?.url);

    if (!u || seen.has(u.href)) continue;

    seen.add(u.href);

    if (u.hostname === 'pbs.twimg.com') {
      const url = originalPhoto(item.url);

      if (!url) continue;

      out.push({
        type: 'photo',
        label: `相片 ${++p}`,
        url,
        preview: item.thumbnail_url || item.url,
        width: number(item.size?.width),
        height: number(item.size?.height),
        format: photoFormat(url),
        quality: 'original'
      });

    } else if (
      u.hostname === 'video.twimg.com' &&
      u.pathname.toLowerCase().endsWith('.mp4')
    ) {
      const best = bestMP4(item);

      const chosen = best || {
        url: item.url,
        ...inferDimensions({ url: item.url }),
        bitrate: number(item.bitrate),
        quality: 'partial',
        optionsCount: 1
      };

      out.push({
        type: 'video',
        label: `影片 ${++v}`,
        url: chosen.url,
        preview: item.thumbnail_url || '',
        width:
          chosen.width ||
          number(item.size?.width) ||
          null,
        height:
          chosen.height ||
          number(item.size?.height) ||
          null,
        bitrate: chosen.bitrate || null,
        format: 'mp4',
        quality: best?.quality || 'partial',
        optionsCount: chosen.optionsCount || 1
      });
    }
  }

  return out;
}

// timeout 包含 fetch 與完整 response body。
async function fetchJson(url, sourceName, parentSignal) {
  const c = new AbortController();
  const onAbort = () => c.abort();

  if (parentSignal) {
    if (parentSignal.aborted) {
      c.abort();
    } else {
      parentSignal.addEventListener(
        'abort',
        onAbort,
        { once: true }
      );
    }
  }

  const timer = setTimeout(
    () => c.abort(),
    UPSTREAM_TIMEOUT_MS
  );

  try {
    const response = await fetch(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': APP_USER_AGENT
      },
      signal: c.signal,
      redirect: 'follow'
    });

    const text = await response.text();

    let data;

    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      const e = new Error(
        `${sourceName} HTTP ${response.status} 非 JSON 回應`
      );
      e.status = response.status;
      throw e;
    }

    const apiCode = Number(data?.code) || 0;

    const status = !response.ok
      ? response.status
      : (
          apiCode && apiCode !== 200
            ? apiCode
            : response.status
        );

    if (
      !response.ok ||
      !data ||
      (apiCode && apiCode !== 200)
    ) {
      const detail =
        data?.message ||
        data?.error ||
        data?.status?.reason ||
        '';

      const e = new Error(
        `${sourceName} HTTP ${response.status}` +
        (
          apiCode && apiCode !== response.status
            ? ` / code ${apiCode}`
            : ''
        ) +
        (
          detail
            ? `：${String(detail).slice(0, 80)}`
            : ''
        )
      );

      e.status = status;
      throw e;
    }

    return data;

  } catch (error) {
    if (
      c.signal.aborted &&
      error.name === 'AbortError'
    ) {
      const e = new Error(`${sourceName} 超時或已取消`);
      e.status = 408;
      throw e;
    }

    throw error;

  } finally {
    clearTimeout(timer);

    if (parentSignal) {
      parentSignal.removeEventListener('abort', onAbort);
    }
  }
}

function parseFx(data) {
  const status = data?.status;

  if (!status || status.type === 'tombstone') {
    throw new Error('帖子不存在或不可公開讀取');
  }

  const media = fromFx(status);

  if (!media.length) {
    throw new Error('FxTwitter 成功回應，但沒有可下載媒體');
  }

  return {
    status,
    media,
    source: 'FxTwitter v2'
  };
}

function parseVx(data, post) {
  if (!data || data.error) {
    throw new Error(data?.error || 'VXTwitter 沒有提供帖子');
  }

  const media = fromVx(data);

  if (!media.length) {
    throw new Error('VXTwitter 沒有提供可下載媒體');
  }

  return {
    status: {
      id: data.tweetID || post.id,
      url: data.tweetURL || post.url,
      text: data.text || '',
      author: {
        name: data.user_name || '',
        screen_name: data.user_screen_name || ''
      }
    },
    media,
    source: 'VXTwitter'
  };
}

function settle(provider, promise) {
  return promise.then(
    value => ({ ok: true, provider, value }),
    error => ({ ok: false, provider, error })
  );
}

function timedProvider(provider, task, timings) {
  const started = Date.now();

  return settle(
    provider,
    Promise.resolve().then(task).finally(() => {
      timings[provider] = Date.now() - started;
    })
  );
}

// 主要來源並行；遇到可切換的錯誤時提早啟動舊版備援。
async function resolvePost(post) {
  const started = Date.now();
  const timings = {};
  const errors = [];

  const controllers = {
    fx: new AbortController(),
    vx: new AbortController(),
    legacy: new AbortController()
  };

  const fxPromise = timedProvider('fx', async () => {
    const data = await fetchJson(
      `https://api.fxtwitter.com/2/status/${post.id}`,
      'FxTwitter v2',
      controllers.fx.signal
    );

    return parseFx(data);
  }, timings);

  const vxPromise = timedProvider('vx', async () => {
    const data = await fetchJson(
      `https://api.vxtwitter.com/${encodeURIComponent(post.handle)}/status/${post.id}`,
      'VXTwitter',
      controllers.vx.signal
    );

    return parseVx(data, post);
  }, timings);

  let legacyPromise = null;

  const pending = new Map([
    ['fx', fxPromise],
    ['vx', vxPromise]
  ]);

  const startLegacy = () => {
    if (legacyPromise) return legacyPromise;

    legacyPromise = timedProvider('legacy', async () => {
      const data = await fetchJson(
        `https://api.fxtwitter.com/${encodeURIComponent(post.handle)}/status/${post.id}`,
        'FxTwitter legacy',
        controllers.legacy.signal
      );

      const parsed = parseFx(data);

      return {
        ...parsed,
        source: 'FxTwitter legacy'
      };
    }, timings);

    pending.set('legacy', legacyPromise);

    return legacyPromise;
  };

  const abortOthers = keep => {
    for (const [name, controller] of Object.entries(controllers)) {
      if (name !== keep) controller.abort();
    }
  };

  const recordError = result => {
    const names = {
      fx: 'FxTwitter v2',
      vx: 'VXTwitter',
      legacy: 'FxTwitter legacy'
    };

    errors.push(
      `${names[result.provider]}: ${
        String(result.error?.message || result.error)
      }`
    );
  };

  const success = result => ({
    ...result.value,
    elapsedMs: Date.now() - started,
    providerTimings: { ...timings }
  });

  while (pending.size) {
    const result = await Promise.race(
      [...pending.values()]
    );

    pending.delete(result.provider);

    if (!result.ok) {
      recordError(result);

      const status =
        Number(result.error?.status) || 0;

      if (
        !legacyPromise &&
        [0, 401, 403, 404].includes(status)
      ) {
        startLegacy();
      }

      continue;
    }

    if (result.provider === 'fx') {
      abortOthers('fx');
      return success(result);
    }

    if (result.provider === 'vx') {
      if (pending.has('fx')) {
        const fxGrace = await Promise.race([
          fxPromise,
          sleep(QUALITY_GRACE_MS).then(() => null)
        ]);

        if (fxGrace?.ok) {
          abortOthers('fx');
          return success(fxGrace);
        }

        if (fxGrace && !fxGrace.ok) {
          pending.delete('fx');
          recordError(fxGrace);
        }
      }

      abortOthers('vx');
      return success(result);
    }

    if (result.provider === 'legacy') {
      if (pending.has('fx')) {
        const fxCandidate = await Promise.race([
          fxPromise,
          sleep(QUALITY_GRACE_MS).then(() => null)
        ]);

        if (fxCandidate?.ok) {
          abortOthers('fx');
          return success(fxCandidate);
        }

        if (fxCandidate && !fxCandidate.ok) {
          pending.delete('fx');
          recordError(fxCandidate);
        }
      }

      if (pending.has('vx')) {
        const vxCandidate = await Promise.race([
          vxPromise,
          sleep(FALLBACK_GRACE_MS).then(() => null)
        ]);

        if (vxCandidate?.ok) {
          abortOthers('vx');
          return success(vxCandidate);
        }

        if (vxCandidate && !vxCandidate.ok) {
          pending.delete('vx');
          recordError(vxCandidate);
        }
      }

      abortOthers('legacy');
      return success(result);
    }
  }

  for (const controller of Object.values(controllers)) {
    controller.abort();
  }

  return {
    errors,
    elapsedMs: Date.now() - started,
    providerTimings: { ...timings }
  };
}

async function handleApi(request) {
  let post;

  try {
    post = parsePostLink(
      new URL(request.url).searchParams.get('url')
    );
  } catch (error) {
    return json({
      ok: false,
      error: error.message,
      retryable: false
    }, 400);
  }

  const result = await resolvePost(post);

  if (result.errors) {
    console.error(
      'X parsing failed',
      post.id,
      result.errors,
      result.providerTimings
    );

    return json({
      ok: false,
      error:
        '解析來源暫時無法取得帖子。' +
        result.errors.join('；').slice(0, 350),
      retryable: true,
      elapsedMs: result.elapsedMs,
      providerTimings: result.providerTimings
    }, 503);
  }

  const author = result.status.author || {};

  return json({
    ok: true,
    source: result.source,
    elapsedMs: result.elapsedMs,
    providerTimings: result.providerTimings,

    post: {
      id: result.status.id || post.id,
      url: result.status.url || post.url,
      text: result.status.text || '',

      author: {
        name: author.name || author.display_name || '',
        username: author.screen_name || author.username || ''
      }
    },

    media: result.media
  }, 200);
}

function cleanFilename(value, fallback) {
  return String(value || fallback)
    .replace(/[\r\n\\/"<>:|?*\x00-\x1f]/g, '_')
    .slice(0, 120) || fallback;
}

async function handleDownload(request) {
  if (!['GET', 'HEAD'].includes(request.method)) {
    return new Response(
      'Method not allowed',
      { status: 405 }
    );
  }

  const params =
    new URL(request.url).searchParams;

  const upstreamUrl = mediaUrl(
    params.get('url')
  );

  if (!upstreamUrl) {
    return new Response(
      'Media host not allowed',
      { status: 403 }
    );
  }

  const headers = new Headers({
    Accept: '*/*',
    'Accept-Encoding': 'identity'
  });

  // 保留 Safari Range、續傳及條件式請求。
  for (const name of [
    'range',
    'if-range',
    'if-none-match',
    'if-modified-since'
  ]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  let upstream;

  try {
    upstream = await fetch(upstreamUrl.href, {
      method: request.method,
      headers,
      redirect: 'follow'
    });

  } catch (error) {
    console.error('Media CDN error', error);

    return new Response(
      'Media CDN temporarily unavailable',
      { status: 502 }
    );
  }

  if (!upstream.ok) {
    return new Response(
      `Media CDN HTTP ${upstream.status}`,
      { status: upstream.status }
    );
  }

  const isVideo =
    upstreamUrl.hostname === 'video.twimg.com';

  const contentType = String(
    upstream.headers.get('content-type') || ''
  ).toLowerCase();

  if (
    contentType &&
    isVideo &&
    !contentType.startsWith('video/') &&
    !contentType.includes('octet-stream')
  ) {
    return new Response(
      'Media CDN returned an unexpected content type',
      { status: 502 }
    );
  }

  if (
    contentType &&
    !isVideo &&
    !contentType.startsWith('image/')
  ) {
    return new Response(
      'Media CDN returned an unexpected content type',
      { status: 502 }
    );
  }

  const responseHeaders = new Headers();

  for (const name of [
    'content-type',
    'content-length',
    'content-range',
    'accept-ranges',
    'etag',
    'last-modified'
  ]) {
    const value = upstream.headers.get(name);

    if (value) {
      responseHeaders.set(name, value);
    }
  }

  const filename = cleanFilename(
    params.get('filename'),
    isVideo ? 'X-video.mp4' : 'X-photo.jpg'
  );

  const ascii = filename.replace(
    /[^\x20-\x7e]/g,
    '_'
  );

  responseHeaders.set(
    'Content-Disposition',
    `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`
  );

  responseHeaders.set(
    'Cache-Control',
    'private, no-store'
  );

  responseHeaders.set(
    'X-Content-Type-Options',
    'nosniff'
  );

  return new Response(
    request.method === 'HEAD' ? null : upstream.body,
    {
      status: upstream.status,
      headers: responseHeaders
    }
  );
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;

    if (path === '/api' || path === '/api/') {
      if (request.method !== 'GET') {
        return json({
          ok: false,
          error: 'Method not allowed'
        }, 405);
      }

      try {
        return await handleApi(request);
      } catch (error) {
        console.error('API handler error', error);

        return json({
          ok: false,
          error: '解析器內部錯誤，請查看 Cloudflare Logs',
          retryable: true
        }, 500);
      }
    }

    if (path === '/download' || path === '/download/') {
      return handleDownload(request);
    }

    return env.ASSETS.fetch(request);
  }
};
