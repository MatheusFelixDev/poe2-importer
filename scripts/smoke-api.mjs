const BASE_URL = process.env.API_BASE_URL ?? "http://localhost:3000";
const PATCH_VERSION = process.env.PATCH_VERSION ?? "1.0.1.2.2";
const SAMPLE_ITEM_KEY = process.env.SAMPLE_ITEM_KEY ?? "";
const EMPTY_MODS_ITEM_KEY = process.env.EMPTY_MODS_ITEM_KEY ?? "";
const MAX_PAGES = Number(process.env.MAX_PAGES ?? "5");

function assert(condition, message) {
  if (!condition) {
    throw new Error(`FAIL: ${message}`);
  }
}

async function fetchJson(path) {
  const url = `${BASE_URL}${path}`;
  const res = await fetch(url);
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, url };
}

function assertPageEnvelope(body, label, page, expectedPageSize) {
  assert(body && typeof body === "object", `${label} page=${page} não retornou objeto JSON`);
  assert(Array.isArray(body.items), `${label} page=${page} ausente ou inválido: items`);
  assert(typeof body.total === "number", `${label} page=${page} ausente ou inválido: total`);
  assert(body.page === page, `${label} esperava page=${page}, recebeu ${body.page}`);
  assert(
    body.pageSize === expectedPageSize,
    `${label} esperava pageSize=${expectedPageSize}, recebeu ${body.pageSize}`
  );
  assert(typeof body.totalPages === "number", `${label} ausente ou inválido: totalPages`);
}

function rowKey(row) {
  return row?.key ?? row?.baseKey ?? row?.id ?? JSON.stringify(row);
}

async function checkPagination(label, buildPath, pageSize) {
  const seen = new Set();
  let totalPages = Infinity;
  let totalReported = null;
  let pagesChecked = 0;

  for (let page = 1; page <= MAX_PAGES && page <= totalPages; page++) {
    const { status, body, url } = await fetchJson(buildPath(page));
    assert(status === 200, `${label} page=${page} esperava 200, recebeu ${status} (${url})`);
    assertPageEnvelope(body, label, page, pageSize);

    totalPages = body.totalPages;
    totalReported = body.total;

    if (body.items.length === 0) break;

    for (const row of body.items) {
      const k = rowKey(row);
      assert(!seen.has(k), `${label} duplicata detectada na page=${page}: key=${k}`);
      seen.add(k);
    }
    pagesChecked++;
  }

  console.log(
    `OK ${label}: pages=${pagesChecked}, uniqueKeys=${seen.size}` +
      (totalReported !== null ? `, totalReported=${totalReported}` : "")
  );
  return [...seen];
}

async function main() {
  console.log(`Testing ${BASE_URL} (patchVersion=${PATCH_VERSION})`);

  // 1. GET /api/items (envelope + paginação + filtros)
  const itemKeys = await checkPagination(
    "GET /api/items",
    (page) => {
      const params = new URLSearchParams({
        patchVersion: PATCH_VERSION,
        page: String(page),
        pageSize: "20",
      });
      return `/api/items?${params.toString()}`;
    },
    20
  );

  const filteredItems = await fetchJson(
    `/api/items?patchVersion=${encodeURIComponent(PATCH_VERSION)}&maxDropLevel=10&page=1&pageSize=10`
  );
  assert(filteredItems.status === 200, `GET /api/items filtros esperava 200, recebeu ${filteredItems.status}`);
  assertPageEnvelope(filteredItems.body, "GET /api/items (filtros)", 1, 10);
  console.log("OK GET /api/items (filtros maxDropLevel=10)");

  // 2. GET /api/gems (envelope + paginação + filtro tag)
  await checkPagination(
    "GET /api/gems",
    (page) => {
      const params = new URLSearchParams({
        patchVersion: PATCH_VERSION,
        page: String(page),
        pageSize: "20",
      });
      return `/api/gems?${params.toString()}`;
    },
    20
  );

  const filteredGems = await fetchJson(
    `/api/gems?patchVersion=${encodeURIComponent(PATCH_VERSION)}&tag=Spell&page=1&pageSize=10`
  );
  assert(filteredGems.status === 200, `GET /api/gems?tag=Spell esperava 200, recebeu ${filteredGems.status}`);
  assertPageEnvelope(filteredGems.body, "GET /api/gems (tag=Spell)", 1, 10);
  console.log("OK GET /api/gems (filtro tag=Spell)");

  // 3. GET /api/items/:key/mods (existente, sem pools opcional e 404)
  const targetKey = SAMPLE_ITEM_KEY || itemKeys[0];
  assert(targetKey, "Nenhuma chave de item disponível para testar GET /api/items/:key/mods");

  const modsRes = await fetchJson(
    `/api/items/${encodeURIComponent(targetKey)}/mods?patchVersion=${encodeURIComponent(PATCH_VERSION)}`
  );
  assert(modsRes.status === 200, `GET /api/items/${targetKey}/mods esperava 200, recebeu ${modsRes.status}`);
  assert(
    modsRes.body && Array.isArray(modsRes.body.modPools),
    `GET /api/items/${targetKey}/mods esperava modPools como array`
  );
  console.log(`OK GET /api/items/${targetKey}/mods (pools=${modsRes.body.modPools.length})`);

  if (EMPTY_MODS_ITEM_KEY) {
    const emptyModsRes = await fetchJson(
      `/api/items/${encodeURIComponent(EMPTY_MODS_ITEM_KEY)}/mods?patchVersion=${encodeURIComponent(PATCH_VERSION)}`
    );
    assert(
      emptyModsRes.status === 200,
      `GET /api/items/${EMPTY_MODS_ITEM_KEY}/mods esperava 200, recebeu ${emptyModsRes.status}`
    );
    assert(
      Array.isArray(emptyModsRes.body?.modPools) && emptyModsRes.body.modPools.length === 0,
      `GET /api/items/${EMPTY_MODS_ITEM_KEY}/mods esperava modPools: []`
    );
    console.log(`OK GET /api/items/${EMPTY_MODS_ITEM_KEY}/mods (modPools: [])`);
  }

  const missingModsRes = await fetchJson(
    `/api/items/__nonexistent_key_check__/mods?patchVersion=${encodeURIComponent(PATCH_VERSION)}`
  );
  assert(
    missingModsRes.status === 404,
    `GET /api/items/__nonexistent_key_check__/mods esperava 404, recebeu ${missingModsRes.status}`
  );
  console.log("OK GET /api/items/__nonexistent_key_check__/mods (404)");

  // 4. Paginação inválida -> HTTP 400
  for (const badQuery of ["page=0&pageSize=20", "page=-1&pageSize=20", "page=1&pageSize=999999"]) {
    const badRes = await fetchJson(`/api/items?patchVersion=${encodeURIComponent(PATCH_VERSION)}&${badQuery}`);
    assert(badRes.status === 400, `Query inválida "${badQuery}" esperava 400, recebeu ${badRes.status}`);
    console.log(`OK invalid query "${badQuery}" -> 400`);
  }

  // 5. Ordenação inválida -> HTTP 400
  for (const badQuery of [
    "sortBy=dropLevel&sortDir=sideways",
    "sortBy=unknown&sortDir=asc",
  ]) {
    const badRes = await fetchJson(`/api/items?patchVersion=${encodeURIComponent(PATCH_VERSION)}&${badQuery}`);
    assert(badRes.status === 400, `Ordenação inválida "${badQuery}" esperava 400, recebeu ${badRes.status}`);
    console.log(`OK invalid sorting "${badQuery}" -> 400`);
  }

  for (const badQuery of ["sortBy=name&sortDir=up", "sortBy=dropLevel&sortDir=asc"]) {
    const gemsBadRes = await fetchJson(`/api/gems?patchVersion=${encodeURIComponent(PATCH_VERSION)}&${badQuery}`);
    assert(gemsBadRes.status === 400, `Ordenação inválida gems "${badQuery}" esperava 400, recebeu ${gemsBadRes.status}`);
    console.log(`OK invalid gem sorting "${badQuery}" -> 400`);
  }

  // 6. Filtros tag, tags (CSV) e tagMode (any / all) em /api/items e /api/gems
  const itemTagRes = await fetchJson(
    `/api/items?patchVersion=${encodeURIComponent(PATCH_VERSION)}&tag=weapon&page=1&pageSize=10`
  );
  assert(itemTagRes.status === 200, `GET /api/items?tag=weapon esperava 200, recebeu ${itemTagRes.status}`);
  assertPageEnvelope(itemTagRes.body, "GET /api/items (tag=weapon)", 1, 10);
  console.log(`OK GET /api/items (tag=weapon, total=${itemTagRes.body.total})`);

  for (const tagMode of ["any", "all"]) {
    const itemTagsRes = await fetchJson(
      `/api/items?patchVersion=${encodeURIComponent(PATCH_VERSION)}&tags=${encodeURIComponent("weapon,one_hand")}&tagMode=${tagMode}&page=1&pageSize=10`
    );
    assert(
      itemTagsRes.status === 200,
      `GET /api/items tags/tagMode=${tagMode} esperava 200, recebeu ${itemTagsRes.status}`
    );
    assertPageEnvelope(itemTagsRes.body, `GET /api/items (tagMode=${tagMode})`, 1, 10);
    console.log(`OK GET /api/items (tags=weapon,one_hand, tagMode=${tagMode}, total=${itemTagsRes.body.total})`);
  }

  const gemTagRes = await fetchJson(
    `/api/gems?patchVersion=${encodeURIComponent(PATCH_VERSION)}&tag=Spell&page=1&pageSize=10`
  );
  assert(gemTagRes.status === 200, `GET /api/gems?tag=Spell esperava 200, recebeu ${gemTagRes.status}`);
  assertPageEnvelope(gemTagRes.body, "GET /api/gems (tag=Spell)", 1, 10);
  console.log(`OK GET /api/gems (tag=Spell, total=${gemTagRes.body.total})`);

  for (const tagMode of ["any", "all"]) {
    const gemTagsRes = await fetchJson(
      `/api/gems?patchVersion=${encodeURIComponent(PATCH_VERSION)}&tags=${encodeURIComponent("Spell,Projectile")}&tagMode=${tagMode}&page=1&pageSize=10`
    );
    assert(
      gemTagsRes.status === 200,
      `GET /api/gems tags/tagMode=${tagMode} esperava 200, recebeu ${gemTagsRes.status}`
    );
    assertPageEnvelope(gemTagsRes.body, `GET /api/gems (tagMode=${tagMode})`, 1, 10);
    console.log(`OK GET /api/gems (tags=Spell,Projectile, tagMode=${tagMode}, total=${gemTagsRes.body.total})`);
  }

  for (const badTagMode of ["invalid", "xor"]) {
    const badTagModeRes = await fetchJson(
      `/api/items?patchVersion=${encodeURIComponent(PATCH_VERSION)}&tags=weapon&tagMode=${badTagMode}`
    );
    assert(
      badTagModeRes.status === 400,
      `GET /api/items tagMode=${badTagMode} esperava 400, recebeu ${badTagModeRes.status}`
    );
    console.log(`OK invalid tagMode "${badTagMode}" -> 400`);
  }

  // 7. Busca textual case-insensitive e ordenação estável entre páginas
  const qText = "A";
  const orderedPage1 = await fetchJson(
    `/api/items?patchVersion=${encodeURIComponent(PATCH_VERSION)}&q=${encodeURIComponent(qText)}&sortBy=name&sortDir=asc&page=1&pageSize=5`
  );
  const orderedPage2 = await fetchJson(
    `/api/items?patchVersion=${encodeURIComponent(PATCH_VERSION)}&q=${encodeURIComponent(qText)}&sortBy=name&sortDir=asc&page=2&pageSize=5`
  );
  assert(orderedPage1.status === 200, `GET /api/items?q=${qText} page=1 esperava 200, recebeu ${orderedPage1.status}`);
  assert(orderedPage2.status === 200, `GET /api/items?q=${qText} page=2 esperava 200, recebeu ${orderedPage2.status}`);

  const orderedKeys = [...orderedPage1.body.items, ...orderedPage2.body.items].map(rowKey);
  assert(new Set(orderedKeys).size === orderedKeys.length, "GET /api/items ordenação estável duplicou itens entre páginas");
  for (const row of [...orderedPage1.body.items, ...orderedPage2.body.items]) {
    const searchable = `${row.name ?? ""} ${row.key ?? ""}`.toLocaleLowerCase();
    assert(searchable.includes(qText.toLocaleLowerCase()), `GET /api/items?q=${qText} retornou item sem correspondência`);
  }
  console.log("OK GET /api/items q + ordenação estável entre páginas");
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});