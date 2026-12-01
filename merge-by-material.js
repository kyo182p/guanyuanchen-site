// 依材質合併(第 5 週從 viewer/index.html 的 batchByMaterial 抽出來,給檢視頁和網站端共用)。
// 用途:一個房間擺好以後,把「材質外觀相同」的網格合成一個網格,一組材質只剩 1 個 draw call。
//   重複物件(錦鯉、石獅×2、地面×6、燭台×2…)和不同物件的同色零件都會併在一起。
//
// 用法:
//   import { mergeByMaterial } from './merge-by-material.js';
//   const { group, stats } = mergeByMaterial(room, { keep: ['g23_flame', 'g07_safe_before'] });
//   scene.remove(room); scene.add(group);
//
// 輸入 root:一個 THREE.Object3D(通常是一個房間的 Group)。它的每個「擺上去的物件」要在 userData 帶 id:
//   userData.objectId(擺放表上的 id,例 g15_shishi)和/或 userData.assetId(實際載入的 id,例 g15_shishi_scene)。
//   往上找祖先:網格屬於最近一個帶 objectId/assetId 的祖先。沒帶 id 的網格一律合併。
// 選項:
//   keep      要保持獨立的物件 id 清單(objectId 或 assetId 任一個符合就算)。這些物件整個複製到輸出、不合併,
//             可以單獨點選、隱藏、做動畫。輸出裡用 group.getObjectByProperty('name', ...) 或 userData 找得到。
//   keyOf     自訂「材質外觀」的分組鍵(預設 materialKey)。
// 回傳 { group, stats }:
//   group     新的 THREE.Group(本身是單位矩陣,所有頂點/物件已經換到世界座標;直接加到 scene,不要再套 root 的 transform)。
//             合併網格的 name = 'merged:<序號>',userData.merged = { key, count(併了幾個網格) }。
//   stats     { meshesIn, meshesOut, merged, kept, standalone }:合併前網格數、合併後網格數(= 大約的 draw call)、
//             合併網格數、保持獨立的物件數、因為不能合併而原樣保留的網格數。
// 不改輸入:root 的網格、幾何、材質都不動(幾何複製一份再合併;材質 clone 一份打開 vertexColors)。
// 限制(見 docs/website-merge.md):
//   1. 合併後同一組材質的半透明件(火焰外焰、蜘蛛網、檀香煙…)變成一個網格,彼此之間不做前後排序。
//   2. 合併的部分不能單獨點選/隱藏;要互動的件放進 keep。
//   3. 只保留 position、normal、color 三個屬性(現在的 glb 都沒有貼圖);材質有貼圖(map)的網格不合併、原樣保留。
//   4. 多材質網格(material 是陣列)、SkinnedMesh、InstancedMesh、Points/Line 不合併、原樣保留。
// 第 6 週:分組時也看網格的 castShadow/receiveShadow——投影設定不同的網格不會併在一起,合併網格沿用那一組的設定
//   (以前一律設成投影)。所以合併前把火焰外焰設成不投影(見 setNoShadow),合併後它仍然不投影。
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// 材質外觀相同 = 這些欄位都一樣(和第 4 週 batchByMaterial 的分組鍵相同)
export const materialKey = (m) => [m.type, m.color?.getHexString(), m.roughness, m.metalness, m.emissive?.getHexString(),
  m.transparent, m.opacity, m.side, m.alphaTest, m.depthWrite].join('|');

// 第 6 週:合併前要關掉投影的半透明件(物件 id → 該物件裡「半透明材質」的網格不投影)。
// 火焰外焰(半透明深藍)投影會在地上畫出一圈實心的深色尖影;內焰不透明,照常投影。
export const NO_SHADOW_TRANSLUCENT = ['g23_flame'];

// 把 root 底下屬於 ids 物件、材質是半透明(transparent)的網格設成 castShadow = false。回傳改了幾個網格。
// 物件判斷和合併一樣:往上找最近一個帶 userData.objectId/assetId 的祖先;root 本身帶 id 也算(單件檢視)。
export function setNoShadow(root, ids = NO_SHADOW_TRANSLUCENT) {
  const set = new Set(ids);
  let n = 0;
  root.traverse((o) => {
    if (!o.isMesh) return;
    let owner = null;
    for (let p = o; p; p = p.parent) { if (idsOf(p).length) { owner = p; break; } if (p === root) break; }
    if (!owner || !idsOf(owner).some((id) => set.has(id))) return;
    if ([].concat(o.material).some((m) => m.transparent)) { o.castShadow = false; n++; }
  });
  return n;
}

const idsOf = (o) => [o.userData?.objectId, o.userData?.assetId].filter(Boolean);

// 網格屬於哪個物件:往上找最近一個帶 id 的祖先(到 root 為止)
function ownerOf(o, root) {
  for (let p = o; p && p !== root; p = p.parent) if (idsOf(p).length) return p;
  return null;
}

function canMerge(o) {
  if (!o.isMesh || o.isSkinnedMesh || o.isInstancedMesh) return false;
  if (Array.isArray(o.material)) return false;
  if (o.material.map) return false;
  return !!o.geometry?.attributes?.position;
}

// 世界座標的複製品(輸出 group 是單位矩陣)
function cloneWorld(o) {
  const c = o.clone(true);
  o.matrixWorld.decompose(c.position, c.quaternion, c.scale);
  return c;
}

export function mergeByMaterial(root, { keep = [], keyOf = materialKey } = {}) {
  const keepSet = new Set(keep);
  root.updateMatrixWorld(true);
  const out = new THREE.Group();
  out.name = 'mergedByMaterial';
  const buckets = new Map();
  const keptOwners = new Set();
  const stats = { meshesIn: 0, meshesOut: 0, merged: 0, kept: 0, standalone: 0 };
  root.traverse((o) => {
    if (o.isMesh) stats.meshesIn++;
    if (!o.isMesh || !o.visible) return;
    const owner = ownerOf(o, root);
    if (owner && idsOf(owner).some((id) => keepSet.has(id))) {
      if (!keptOwners.has(owner)) { keptOwners.add(owner); out.add(cloneWorld(owner)); }
      return;
    }
    if (!canMerge(o)) { out.add(cloneWorld(o)); stats.standalone++; return; }
    const k = keyOf(o.material) + `|shadow:${o.castShadow ? 1 : 0}${o.receiveShadow ? 1 : 0}`;   // 投影設定不同不合併
    if (!buckets.has(k)) buckets.set(k, { mat: o.material, geos: [], count: 0, cast: o.castShadow, recv: o.receiveShadow });
    const g = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry;
    const n = g.attributes.position.count;
    const keepGeo = new THREE.BufferGeometry();
    keepGeo.setAttribute('position', g.attributes.position.clone());
    if (g.attributes.normal) keepGeo.setAttribute('normal', g.attributes.normal.clone()); else keepGeo.computeVertexNormals();
    const col = new Float32Array(n * 3).fill(1);            // 頂點色統一成 float RGB(沒有的補白 = 不變暗)
    const c = g.attributes.color;
    if (c) for (let i = 0; i < n; i++) { col[i * 3] = c.getX(i); col[i * 3 + 1] = c.getY(i); col[i * 3 + 2] = c.getZ(i); }
    keepGeo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    keepGeo.applyMatrix4(o.matrixWorld);
    if (o.matrixWorld.determinant() < 0) {                  // 鏡像(scale.x = -1)會把三角形繞向翻過來:換回來
      const p = keepGeo.attributes.position, nn = keepGeo.attributes.normal, cc = keepGeo.attributes.color;
      for (let i = 0; i < p.count; i += 3) for (const a of [p, nn, cc]) {
        for (let j = 0; j < a.itemSize; j++) { const t = a.array[(i + 1) * a.itemSize + j]; a.array[(i + 1) * a.itemSize + j] = a.array[(i + 2) * a.itemSize + j]; a.array[(i + 2) * a.itemSize + j] = t; }
      }
    }
    const b = buckets.get(k);
    b.geos.push(keepGeo); b.count++;
    if (g !== o.geometry) g.dispose();
  });
  let i = 0;
  for (const [key, { mat, geos, count, cast, recv }] of buckets) {
    const m = mat.clone();
    m.vertexColors = true;
    const mesh = new THREE.Mesh(mergeGeometries(geos, false), m);
    mesh.name = `merged:${i++}`;
    mesh.userData.merged = { key, count };
    mesh.castShadow = cast; mesh.receiveShadow = recv;      // 沿用這一組網格的投影設定(第 6 週;以前一律 true)
    out.add(mesh);
    geos.forEach((g) => g.dispose());
    stats.merged++;
  }
  stats.kept = keptOwners.size;
  out.traverse((o) => { if (o.isMesh) stats.meshesOut++; });
  return { group: out, stats };
}
