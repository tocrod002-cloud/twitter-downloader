
const X_HOSTS = new Set([
  'x.com', 'www.x.com',
  'twitter.com', 'www.twitter.com',
  'mobile.twitter.com', 'm.twitter.com'
]);

const MEDIA_HOSTS = new Set([
  'video.twimg.com',
  'pbs.twimg.com'
]);

const APP_USER_AGENT =
  'XMediaDownloader/1.1 (+https://github.com/tocrod002-cloud/twitter-downloader)';

const UPSTREAM_TIMEOUT_MS = 4500;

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
    throw new Error(
      '只支援 x.com 或 twitter.com 帖子連結'
    );
  }

  const match = url.pathname.match(
    /^\/([^/]+)\/(?:status|statuses)\/(\d+)(?:\/|$)/
  );

  if (!match) {
    throw new Error(
      '找不到帖子 ID，請複製完整帖子連結'
    );
  }

  return {
    handle: match[1],
    id: match[2],
    url: url.toString()
  };
}

function number(value) {
  const n = Number(value);

  return Number.isFinite(n) && n > 0
    ? n
    : 0;
}

function mediaUrl(raw, expectedHost = '') {
  try {
    const url = new URL(raw);

    return url.protocol === 'https:' &&
      MEDIA_HOSTS.has(url.hostname) &&
      (!expectedHost || url.hostname === expectedHost)
      ? url
      : null;

  } catch {
    return null;
  }
}

function inferDimensions(item) {
  let width = number(item?.width);
  let height = number(item?.height);

  if (!width || !height) {
    try {
      const url = new URL(item?.url || '');

      const match = url.pathname.match(
        /\/(\d{2,5})x(\d{2,5})(?:\/|$)/i
      );

      if (match) {
        width = Number(match[1]);
        height = Number(match[2]);
      }

    } catch {
      // 無法取得尺寸時，不虛構解析度。
    }
  }

  return { width, height };
}

function originalPhoto(raw) {
  const url = mediaUrl(
    raw,
    'pbs.twimg.com'
  );

  if (!url) return null;

  url.searchParams.set('name', 'orig');

  return url.href;
}

function photoFormat(raw, proposed = '') {
  const allowed = [
    'jpg', 'jpeg', 'png', 'webp'
  ];

  const candidate =
    String(proposed || '').toLowerCase();

  if (allowed.includes(candidate)) {
    return candidate === 'jpeg'
      ? 'jpg'
      : candidate;
  }

  try {
    const url = new URL(raw);

    const queryFormat = String(
      url.searchParams.get('format') || ''
    ).toLowerCase();

    if (allowed.includes(queryFormat)) {
      return queryFormat === 'jpeg'
        ? 'jpg'
        : queryFormat;
    }

    const pathFormat = url.pathname.match(
      /\.(jpg|jpeg|png|webp)$/i
    )?.[1]?.toLowerCase();

    return pathFormat === 'jpeg'
      ? 'jpg'
      : (pathFormat || 'jpg');

  } catch {
    return 'jpg';
  }
}

function isMp4Variant(variant) {
  const url = mediaUrl(
    variant?.url,
    'video.twimg.com'
  );

  if (
    !url ||
    !url.pathname.toLowerCase().endsWith('.mp4')
  ) {
    return false;
  }

  const container = String(
    variant.container || ''
  ).toLowerCase();

  return (
    container === 'mp4' ||
    container === 'video/mp4' ||
    container === ''
  );
}

function bestMP4(item) {
  const candidates = new Map();

  const formats = Array.isArray(item?.formats)
    ? item.formats
    : [];

  for (const variant of formats) {
    if (!isMp4Variant(variant)) continue;

    const dims = inferDimensions(variant);

    candidates.set(variant.url, {
      url: variant.url,
      width: dims.width,
      height: dims.height,
      bitrate: number(variant.bitrate),
      size: number(variant.size)
    });
  }

  // 主影片 URL 也納入比較。
  if (isMp4Variant(item)) {
    const dims = inferDimensions(item);
    const previous = candidates.get(item.url);

    if (!previous) {
      candidates.set(item.url, {
        url: item.url,
        width: dims.width,
        height: dims.height,
        bitrate: number(item.bitrate),
        size: number(item.size || item.filesize)
      });
    } else {
      previous.width ||= dims.width;
      previous.height ||= dims.height;
      previous.bitrate ||= number(item.bitrate);
      previous.size ||= number(item.size || item.filesize);
    }
  }

  const options = [...candidates.values()];

  options.sort((a, b) =>
    (b.width * b.height) -
    (a.width * a.height) ||
    b.bitrate - a.bitrate ||
    b.size - a.size
  );

  if (!options.length) return null;

  const best = options[0];

  const dimensionsIncomplete =
    options.some(v => !v.width || !v.height);

  return {
    ...best,
    quality: dimensionsIncomplete
      ? 'partial'
      : 'listed',
    optionsCount: options.length
  };
}

function fromFx(status) {
  const media = status?.media || {};

  const all =
    Array.isArray(media.all) && media.all.length
      ? media.all
      : [
          ...(Array.isArray(media.photos)
            ? media.photos
            : []),
          ...(Array.isArray(media.videos)
            ? media.videos
            : [])
        ];

  const output = [];
  const seen = new Set();

  let photoIndex = 0;
  let videoIndex = 0;

  for (const item of all) {
    if (!item || typeof item !== 'object') continue;

    const type = String(
      item.type || ''
    ).toLowerCase();

    if (type === 'photo' || type === 'image') {
      const url = originalPhoto(item.url);

      if (!url || seen.has(url)) continue;

      seen.add(url);

      output.push({
        type: 'photo',
        label: `相片 ${++photoIndex}`,
        url,
        preview: item.url || url,
        width: number(item.width),
        height: number(item.height),
        format: photoFormat(url, item.format),
        quality: 'original'
      });

      continue;
    }

    if (
      ['video', 'gif', 'animated_gif'].includes(type)
    ) {
      const best = bestMP4(item);

      if (!best || seen.has(best.url)) continue;

      seen.add(best.url);

      output.push({
        type: type === 'video' ? 'video' : 'gif',

        label:
          `${type === 'video' ? '影片' : 'GIF'} ${++videoIndex}`,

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

      continue;
    }

    if (type === 'mosaic_photo') {
      const raw =
        item.formats?.jpeg ||
        item.formats?.webp;

      const url = originalPhoto(raw);

      if (!url || seen.has(url)) continue;

      seen.add(url);

      output.push({
        type: 'photo',
        label: `拼圖 ${++photoIndex}`,
        url,
        preview: raw,
        width: number(item.width),
        height: number(item.height),
        format: photoFormat(url),
        quality: 'mosaic'
      });
    }
  }

  return output;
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

  const output = [];
  const seen = new Set();

  let photoIndex = 0;
  let videoIndex = 0;

  for (const item of entries) {
    const urlObject = mediaUrl(item?.url);

    if (
      !urlObject ||
      seen.has(urlObject.href)
    ) {
      continue;
    }

    seen.add(urlObject.href);

    if (urlObject.hostname === 'pbs.twimg.com') {
      const url = originalPhoto(item.url);

      if (!url) continue;

      output.push({
        type: 'photo',
        label: `相片 ${++photoIndex}`,
        url,
        preview: item.thumbnail_url || item.url,
        width: number(item.size?.width),
        height: number(item.size?.height),
        format: photoFormat(url),
        quality: 'original'
      });

    } else if (
      urlObject.hostname === 'video.twimg.com' &&
      urlObject.pathname.toLowerCase().endsWith('.mp4')
    ) {
      const dims = inferDimensions({
        url: item.url
      });

      output.push({
        type: 'video',
        label: `影片 ${++videoIndex}`,
        url: item.url,
        preview: item.thumbnail_url || '',
        width:
          dims.width ||
          number(item.size?.width) ||
          null,

        height:
          dims.height ||
          number(item.size?.height) ||
          null,

        bitrate: number(item.bitrate) || null,
        format: 'mp4',
        quality: 'partial',
        optionsCount: 1
      });
    }
  }

  return output;
}

async function fetchJsonOnce(
  url,
  sourceName,
  externalSignal = null
) {
  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    UPSTREAM_TIMEOUT_MS
  );

  const abortFromParent = () =>
    controller.abort();

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener(
        'abort',
        abortFromParent,
        { once: true }
      );
    }
  }

  let response;
  let text;

  try {
    response = await fetch(url, {
      headers: {
        'Accept': 'application/json',
        'User-Agent': APP_USER_AGENT
      },
      signal: controller.signal,
      redirect: 'follow'
    });

    text = await response.text();

  } finally {
    clearTimeout(timeout);

    if (externalSignal) {
      externalSignal.removeEventListener(
        'abort',
        abortFromParent
      );
    }
  }

  let data = null;

  try {
    data = text
      ? JSON.parse(text)
      : null;

  } catch {
    const error = new Error(
      `HTTP ${response.status} 非 JSON 回應`
    );

    error.status = response.status;

    throw error;
  }

  const apiCode =
    Number(data?.code) || 0;

  const effectiveStatus =
    !response.ok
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

    const error = new Error(
      `${sourceName} HTTP ${response.status}` +
      (
        apiCode && apiCode !== response.status
          ? ` / code ${apiCode}`
          : ''
      ) +
      (
        detail
          ? `：${String(detail).slice(0, 90)}`
          : ''
      )
    );

    error.status = effectiveStatus;

    throw error;
  }

  return data;
}

function parseFxPayload(data) {
  const status = data?.status;

  if (
    !status ||
    status.type === 'tombstone'
  ) {
    throw new Error(
      '帖子不存在或不可公開讀取'
    );
  }

  const media = fromFx(status);

  if (!media.length) {
    throw new Error(
      'FxTwitter 已回應，但沒有可下載媒體'
    );
  }

  return {
    status,
    media,
    source: 'FxTwitter v2'
  };
}

function parseLegacyPayload(data) {
  const status =
    data?.tweet ||
    data?.status;

  if (
    !status ||
    status.type === 'tombstone'
  ) {
    throw new Error(
      'Legacy API 沒有提供可讀取帖子'
    );
  }

  const media = fromFx(status);

  if (!media.length) {
    throw new Error(
      'Legacy API 沒有提供可下載媒體'
    );
  }

  return {
    status,
    media,
    source: 'FxTwitter legacy'
  };
}

function parseVxPayload(data, post) {
  if (!data || data.error) {
    throw new Error(
      data?.error ||
      'VXTwitter 沒有提供帖子'
    );
  }

  const media = fromVx(data);

  if (!media.length) {
    throw new Error(
      'VXTwitter 沒有提供可下載媒體'
    );
  }

  return {
    status: {
      id: data.tweetID || post.id,
      url: post.url,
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

async function resolvePost(post) {
  const errors = [];
  let fxStatus = 0;

  const started = Date.now();

  // 第一優先：FxTwitter v2，只請求一次。
  try {
    const data = await fetchJsonOnce(
      `https://api.fxtwitter.com/2/status/${post.id}`,
      'FxTwitter v2'
    );

    return {
      ...parseFxPayload(data),
      elapsedMs: Date.now() - started
    };

  } catch (error) {
    fxStatus = Number(error.status) || 0;

    errors.push(
      String(error.message || error)
    );
  }

  // 404 才同時嘗試兩個備援端點。
  if (fxStatus === 404) {
    const fallbackController =
      new AbortController();

    const signal =
      fallbackController.signal;

    const fallbacks = [
      (async () => {
        const data = await fetchJsonOnce(
          `https://api.fxtwitter.com/${encodeURIComponent(post.handle)}/status/${post.id}`,
          'FxTwitter legacy',
          signal
        );

        return parseLegacyPayload(data);
      })(),

      (async () => {
        const data = await fetchJsonOnce(
          `https://api.vxtwitter.com/${encodeURIComponent(post.handle)}/status/${post.id}`,
          'VXTwitter',
          signal
        );

        return parseVxPayload(data, post);
      })()
    ];

    try {
      const fallback = await Promise.any(fallbacks);

      // 找到第一個成功來源後，取消另一個尚未完成的請求。
      fallbackController.abort();

      return {
        ...fallback,
        elapsedMs: Date.now() - started
      };

    } catch (aggregate) {
      fallbackController.abort();

      for (const reason of aggregate.errors || []) {
        errors.push(
          String(reason?.message || reason)
        );
      }
    }

  } else {
    // 401、403、429、5xx、超時：直接切換不同來源。
    // 不再重複轟炸已經失敗的 FxTwitter v2。
    try {
      const data = await fetchJsonOnce(
        `https://api.vxtwitter.com/${encodeURIComponent(post.handle)}/status/${post.id}`,
        'VXTwitter'
      );

      return {
        ...parseVxPayload(data, post),
        elapsedMs: Date.now() - started
      };

    } catch (error) {
      errors.push(
        String(error.message || error)
      );
    }
  }

  return {
    errors,
    elapsedMs: Date.now() - started
  };
}

async function handleApi(request) {
  let post;

  try {
    post = parsePostLink(
      new URL(request.url)
        .searchParams
        .get('url')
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
      result.errors
    );

    return json({
      ok: false,

      error:
        '解析來源暫時無法取得帖子。' +
        result.errors.join('；').slice(0, 350),

      retryable: true,
      elapsedMs: result.elapsedMs
    }, 503);
  }

  const author =
    result.status.author || {};

  return json({
    ok: true,
    source: result.source,
    elapsedMs: result.elapsedMs,

    post: {
      id: result.status.id || post.id,
      url: result.status.url || post.url,
      text: result.status.text || '',

      author: {
        name:
          author.name ||
          author.display_name ||
          '',

        username:
          author.screen_name ||
          author.username ||
          ''
      }
    },

    media: result.media
  });
}

function cleanFilename(value, fallback) {
  return String(value || fallback)
    .replace(
      /[\r\n\\/"<>:|?*\x00-\x1f]/g,
      '_'
    )
    .slice(0, 120) || fallback;
}

async function handleDownload(request) {
  if (
    !['GET', 'HEAD'].includes(request.method)
  ) {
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
    'Accept': '*/*',
    'Accept-Encoding': 'identity'
  });

  // 保留 Safari Range 及續傳請求。
  for (const name of [
    'range',
    'if-range',
    'if-none-match',
    'if-modified-since'
  ]) {
    const value =
      request.headers.get(name);

    if (value) {
      headers.set(name, value);
    }
  }

  let upstream;

  try {
    upstream = await fetch(
      upstreamUrl.href,
      {
        method: request.method,
        headers,
        redirect: 'follow'
      }
    );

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
    isVideo &&
    contentType &&
    !contentType.startsWith('video/') &&
    !contentType.includes('octet-stream')
  ) {
    return new Response(
      'Media CDN returned an unexpected content type',
      { status: 502 }
    );
  }

  if (
    !isVideo &&
    contentType &&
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
    const value =
      upstream.headers.get(name);

    if (value) {
      responseHeaders.set(name, value);
    }
  }

  const fallback = isVideo
    ? 'X-video.mp4'
    : 'X-photo.jpg';

  const filename = cleanFilename(
    params.get('filename'),
    fallback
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
    request.method === 'HEAD'
      ? null
      : upstream.body,
    {
      status: upstream.status,
      headers: responseHeaders
    }
  );
}

export default {
  async fetch(request, env) {
    const path =
      new URL(request.url).pathname;

    if (
      path === '/api' ||
      path === '/api/'
    ) {
      if (request.method !== 'GET') {
        return json({
          ok: false,
          error: 'Method not allowed'
        }, 405);
      }

      try {
        return await handleApi(request);

      } catch (error) {
        console.error(
          'API handler error',
          error
        );

        return json({
          ok: false,
          error: '解析器內部錯誤，請查看 Cloudflare Logs',
          retryable: true
        }, 500);
      }
    }

    if (
      path === '/download' ||
      path === '/download/'
    ) {
      return handleDownload(request);
    }

    return env.ASSETS.fetch(request);
  }
};
