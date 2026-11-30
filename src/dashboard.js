// Browser pages report library-wide statistics independently of the active search.
const source = `WITH files AS (
  SELECT key, body, json_extract(body,'$.name') AS name, coalesce(json_extract(body,'$.folder'),'') AS folder,
    json_extract(body,'$.contentType') AS mime, json_extract(body,'$.size') AS size,
    json_extract(body,'$.createdAt') AS created, json_extract(body,'$.expiresAt') AS expiry,
    json_extract(body,'$.downloads') AS downloads, json_extract(body,'$.maxDownloads') AS maximum
  FROM records WHERE key >= ?1 AND key < ?2
), classified AS (
  SELECT *, CASE WHEN expiry <= ?3 OR downloads >= maximum THEN 'expired'
    WHEN expiry <= ?3 + 86400000 OR (maximum > 1 AND maximum - downloads <= 2) THEN 'soon'
    WHEN expiry IS NULL THEN 'permanent' ELSE 'active' END AS status FROM files
)`;

const categories = {
  image: 'png jpg jpeg gif webp svg avif bmp ico', video: 'mp4 mov webm mkv avi m4v',
  audio: 'mp3 wav flac aac ogg m4a', archive: 'zip rar 7z tar gz bz2 xz dmg iso apk ipa',
  code: 'js ts py go rs java c cpp h json yaml yml toml sh sql html css md'
};
const category = 'CASE ' + Object.entries(categories).map(([label, extensions]) => {
  const tests = extensions.split(' ').map(ext => "lower(name) GLOB '*." + ext + "'");
  if (['image','video','audio'].includes(label)) tests.push("mime LIKE '" + label + "/%'");
  return 'WHEN ' + tests.join(' OR ') + " THEN '" + label + "'";
}).join(' ') + " ELSE 'doc' END";

const ordering = { created_desc: 'created DESC', size_desc: 'size DESC', downloads_desc: 'downloads DESC',
  expiry_asc: 'expiry IS NULL, expiry ASC' };

export async function dashboardPage(request, env, prefix, publicRecord) {
  const params = new URL(request.url).searchParams;
  const page = Number(params.get('page') ?? 0), size = 50;
  const sort = params.get('sort') || 'created_desc', filter = params.get('filter') || 'all';
  if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(page * size) ||
      !Object.hasOwn(ordering,sort) || !['all','active','expired','soon','permanent'].includes(filter)) {
    return Response.json({error:{code:'INVALID_QUERY',message:'无效的分页或筛选条件'}},{status:400});
  }
  const base = [prefix, prefix + '\uffff', Date.now()];
  const search = (params.get('q') || '').trim().toLowerCase();
  const where = `WHERE (?4 = 'all' OR status = ?4 OR (?4 = 'active' AND status <> 'expired'))
    AND (?5 = '' OR instr(lower(name || ' ' || folder || '/' || name || ' ' || ${category} || ' ' || mime), ?5) > 0)`;
  const [totals, rows] = await Promise.all([
    env.DB.prepare(source + ` SELECT count(*) AS total, total(size) AS bytes, total(downloads) AS downloads,
      count(*) FILTER (WHERE status <> 'expired') AS active, count(*) FILTER (WHERE status = 'soon') AS soon,
      count(*) FILTER (WHERE status = 'permanent') AS permanent, count(*) FILTER (WHERE status = 'expired') AS expired
      FROM classified`).bind(...base).first(),
    env.DB.prepare(source + ' SELECT body FROM classified ' + where + ' ORDER BY ' + ordering[sort] +
      ', key LIMIT ?6 OFFSET ?7').bind(...base, filter, search, size + 1, page * size).all()
  ]);
  return Response.json({data:{items:rows.results.slice(0,size).map(row => publicRecord(JSON.parse(row.body),request,env)),
    hasMore:rows.results.length > size, totals}});
}
