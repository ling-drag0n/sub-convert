// 来源指纹见 ../reference/provenance.json；此模块是独立维护的产品源码。
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const qi = (e, t, n = [], documentRef = globalThis.document) => {
  const o = documentRef.createElementNS("http://www.w3.org/2000/svg", e);
  return Object.keys(t).forEach(i => {
    o.setAttribute(i, String(t[i]));
  }), n.length && n.forEach(i => {
    const a = qi(i[0], i[1], i[2] || [], documentRef);
    o.appendChild(a);
  }), o;
};
var $r = ([e, t, n], documentRef) => qi(e, t, n, documentRef);
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const Or = e => Array.from(e.attributes).reduce((t, n) => (t[n.name] = n.value, t), {});
const Fr = e => typeof e == "string" ? e : !e || !e.class ? "" : e.class && typeof e.class == "string" ? e.class.split(" ") : e.class && Array.isArray(e.class) ? e.class : "";
const Pr = e => e.flatMap(Fr).map(n => n.trim()).filter(Boolean).filter((n, o, i) => i.indexOf(n) === o).join(" ");
const Nr = e => e.replace(/(\w)(\w*)(_|-|\s*)/g, (t, n, o) => n.toUpperCase() + o.toLowerCase());
const Qo = (e, {
  nameAttr: t,
  icons: n,
  attrs: o,
  documentRef: r
}) => {
  const i = e.getAttribute(t);
  if (i == null) return;
  const a = Nr(i),
    s = n[a];
  if (!s) return console.warn(`${e.outerHTML} icon name was not found in the provided icons object.`);
  const c = Or(e),
    [u, d, f] = s,
    p = {
      ...d,
      "data-lucide": i,
      ...o,
      ...c
    },
    g = Pr(["lucide", `lucide-${i}`, c, o]);
  g && Object.assign(p, {
    class: g
  });
  const h = $r([u, p, f], r);
  return e.parentNode?.replaceChild(h, e);
};
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const R = {
  xmlns: "http://www.w3.org/2000/svg",
  width: 24,
  height: 24,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  "stroke-width": 2,
  "stroke-linecap": "round",
  "stroke-linejoin": "round"
};
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const ActivityIcon = ["svg", R, [["path", {
  d: "M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const ArchiveIcon = ["svg", R, [["rect", {
  width: "20",
  height: "5",
  x: "2",
  y: "3",
  rx: "1"
}], ["path", {
  d: "M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"
}], ["path", {
  d: "M10 12h4"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const CheckIcon = ["svg", R, [["path", {
  d: "M20 6 9 17l-5-5"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const ChevronRightIcon = ["svg", R, [["path", {
  d: "m9 18 6-6-6-6"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const CircleAlertIcon = ["svg", R, [["circle", {
  cx: "12",
  cy: "12",
  r: "10"
}], ["line", {
  x1: "12",
  x2: "12",
  y1: "8",
  y2: "12"
}], ["line", {
  x1: "12",
  x2: "12.01",
  y1: "16",
  y2: "16"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const CircleCheckIcon = ["svg", R, [["circle", {
  cx: "12",
  cy: "12",
  r: "10"
}], ["path", {
  d: "m9 12 2 2 4-4"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const ClipboardIcon = ["svg", R, [["rect", {
  width: "8",
  height: "4",
  x: "8",
  y: "2",
  rx: "1",
  ry: "1"
}], ["path", {
  d: "M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const Clock3Icon = ["svg", R, [["circle", {
  cx: "12",
  cy: "12",
  r: "10"
}], ["polyline", {
  points: "12 6 12 12 16.5 12"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const CombineIcon = ["svg", R, [["path", {
  d: "M10 18H5a3 3 0 0 1-3-3v-1"
}], ["path", {
  d: "M14 2a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2"
}], ["path", {
  d: "M20 2a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2"
}], ["path", {
  d: "m7 21 3-3-3-3"
}], ["rect", {
  x: "14",
  y: "14",
  width: "8",
  height: "8",
  rx: "2"
}], ["rect", {
  x: "2",
  y: "2",
  width: "8",
  height: "8",
  rx: "2"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const CopyIcon = ["svg", R, [["rect", {
  width: "14",
  height: "14",
  x: "8",
  y: "8",
  rx: "2",
  ry: "2"
}], ["path", {
  d: "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const DatabaseIcon = ["svg", R, [["ellipse", {
  cx: "12",
  cy: "5",
  rx: "9",
  ry: "3"
}], ["path", {
  d: "M3 5V19A9 3 0 0 0 21 19V5"
}], ["path", {
  d: "M3 12A9 3 0 0 0 21 12"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const DownloadIcon = ["svg", R, [["path", {
  d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"
}], ["polyline", {
  points: "7 10 12 15 17 10"
}], ["line", {
  x1: "12",
  x2: "12",
  y1: "15",
  y2: "3"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const ExternalLinkIcon = ["svg", R, [["path", {
  d: "M15 3h6v6"
}], ["path", {
  d: "M10 14 21 3"
}], ["path", {
  d: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const EyeOffIcon = ["svg", R, [["path", {
  d: "M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"
}], ["path", {
  d: "M14.084 14.158a3 3 0 0 1-4.242-4.242"
}], ["path", {
  d: "M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"
}], ["path", {
  d: "m2 2 20 20"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const EyeIcon = ["svg", R, [["path", {
  d: "M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"
}], ["circle", {
  cx: "12",
  cy: "12",
  r: "3"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const FileDownIcon = ["svg", R, [["path", {
  d: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"
}], ["path", {
  d: "M14 2v4a2 2 0 0 0 2 2h4"
}], ["path", {
  d: "M12 18v-6"
}], ["path", {
  d: "m9 15 3 3 3-3"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const FileJsonIcon = ["svg", R, [["path", {
  d: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"
}], ["path", {
  d: "M14 2v4a2 2 0 0 0 2 2h4"
}], ["path", {
  d: "M10 12a1 1 0 0 0-1 1v1a1 1 0 0 1-1 1 1 1 0 0 1 1 1v1a1 1 0 0 0 1 1"
}], ["path", {
  d: "M14 18a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1 1 1 0 0 1-1-1v-1a1 1 0 0 0-1-1"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const FileTextIcon = ["svg", R, [["path", {
  d: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"
}], ["path", {
  d: "M14 2v4a2 2 0 0 0 2 2h4"
}], ["path", {
  d: "M10 9H8"
}], ["path", {
  d: "M16 13H8"
}], ["path", {
  d: "M16 17H8"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const FilesIcon = ["svg", R, [["path", {
  d: "M20 7h-3a2 2 0 0 1-2-2V2"
}], ["path", {
  d: "M9 18a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h7l4 4v10a2 2 0 0 1-2 2Z"
}], ["path", {
  d: "M3 7.6v12.8A1.6 1.6 0 0 0 4.6 22h9.8"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const FolderOpenIcon = ["svg", R, [["path", {
  d: "m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const KeyRoundIcon = ["svg", R, [["path", {
  d: "M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"
}], ["circle", {
  cx: "16.5",
  cy: "7.5",
  r: ".5",
  fill: "currentColor"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const Layers3Icon = ["svg", R, [["path", {
  d: "M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z"
}], ["path", {
  d: "M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12"
}], ["path", {
  d: "M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const ListFilterIcon = ["svg", R, [["path", {
  d: "M3 6h18"
}], ["path", {
  d: "M7 12h10"
}], ["path", {
  d: "M10 18h4"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const LogInIcon = ["svg", R, [["path", {
  d: "M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"
}], ["polyline", {
  points: "10 17 15 12 10 7"
}], ["line", {
  x1: "15",
  x2: "3",
  y1: "12",
  y2: "12"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const MailCheckIcon = ["svg", R, [["path", {
  d: "M22 13V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v12c0 1.1.9 2 2 2h8"
}], ["path", {
  d: "m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"
}], ["path", {
  d: "m16 19 2 2 4-4"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const MailIcon = ["svg", R, [["rect", {
  width: "20",
  height: "16",
  x: "2",
  y: "4",
  rx: "2"
}], ["path", {
  d: "m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const PackageOpenIcon = ["svg", R, [["path", {
  d: "M12 22v-9"
}], ["path", {
  d: "M15.17 2.21a1.67 1.67 0 0 1 1.63 0L21 4.57a1.93 1.93 0 0 1 0 3.36L8.82 14.79a1.655 1.655 0 0 1-1.64 0L3 12.43a1.93 1.93 0 0 1 0-3.36z"
}], ["path", {
  d: "M20 13v3.87a2.06 2.06 0 0 1-1.11 1.83l-6 3.08a1.93 1.93 0 0 1-1.78 0l-6-3.08A2.06 2.06 0 0 1 4 16.87V13"
}], ["path", {
  d: "M21 12.43a1.93 1.93 0 0 0 0-3.36L8.83 2.2a1.64 1.64 0 0 0-1.63 0L3 4.57a1.93 1.93 0 0 0 0 3.36l12.18 6.86a1.636 1.636 0 0 0 1.63 0z"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const RefreshCwIcon = ["svg", R, [["path", {
  d: "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"
}], ["path", {
  d: "M21 3v5h-5"
}], ["path", {
  d: "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"
}], ["path", {
  d: "M8 16H3v5"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const SearchIcon = ["svg", R, [["circle", {
  cx: "11",
  cy: "11",
  r: "8"
}], ["path", {
  d: "m21 21-4.3-4.3"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const SendIcon = ["svg", R, [["path", {
  d: "M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"
}], ["path", {
  d: "m21.854 2.147-10.94 10.939"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const ShieldCheckIcon = ["svg", R, [["path", {
  d: "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"
}], ["path", {
  d: "m9 12 2 2 4-4"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const SmartphoneIcon = ["svg", R, [["rect", {
  width: "14",
  height: "20",
  x: "5",
  y: "2",
  rx: "2",
  ry: "2"
}], ["path", {
  d: "M12 18h.01"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const SplitIcon = ["svg", R, [["path", {
  d: "M16 3h5v5"
}], ["path", {
  d: "M8 3H3v5"
}], ["path", {
  d: "M12 22v-8.3a4 4 0 0 0-1.172-2.872L3 3"
}], ["path", {
  d: "m15 9 6-6"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const CheckSquareIcon = ["svg", R, [["path", {
  d: "M21 10.5V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h12.5"
}], ["path", {
  d: "m9 11 3 3L22 4"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const Trash2Icon = ["svg", R, [["path", {
  d: "M3 6h18"
}], ["path", {
  d: "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"
}], ["path", {
  d: "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"
}], ["line", {
  x1: "10",
  x2: "10",
  y1: "11",
  y2: "17"
}], ["line", {
  x1: "14",
  x2: "14",
  y1: "11",
  y2: "17"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const UploadIcon = ["svg", R, [["path", {
  d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"
}], ["polyline", {
  points: "17 8 12 3 7 8"
}], ["line", {
  x1: "12",
  x2: "12",
  y1: "3",
  y2: "15"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const XIcon = ["svg", R, [["path", {
  d: "M18 6 6 18"
}], ["path", {
  d: "m6 6 12 12"
}]]];
/**
* @license lucide v0.468.0 - ISC
*
* This source code is licensed under the ISC license.
* See the LICENSE file in the root directory of this source tree.
*/
const createIcons = ({
  icons: e = {},
  nameAttr: t = "data-lucide",
  attrs: n = {},
  root: r = globalThis.document
} = {}) => {
  if (!Object.values(e).length) throw new Error(`Please provide an icons object.
If you want to use all the icons you can import it like:
 \`import { createIcons, icons } from 'lucide';
lucide.createIcons({icons});\``);
  const documentRef = r?.nodeType === 9 ? r : r?.ownerDocument;
  if (!r?.querySelectorAll || !documentRef?.createElementNS) throw new Error("`createIcons()` only works in a browser environment.");
  const o = r.querySelectorAll(`[${t}]`);
  if (Array.from(o).forEach(i => Qo(i, {
    nameAttr: t,
    icons: e,
    attrs: n,
    documentRef
  })), t === "data-lucide") {
    const i = r.querySelectorAll("[icon-name]");
    i.length > 0 && (console.warn("[Lucide] Some icons were found with the now deprecated icon-name attribute. These will still be replaced for backwards compatibility, but will no longer be supported in v1.0 and you should switch to data-lucide"), Array.from(i).forEach(a => Qo(a, {
      nameAttr: "icon-name",
      icons: e,
      attrs: n,
      documentRef
    })));
  }
};
export { ActivityIcon, ArchiveIcon, CheckIcon, CheckSquareIcon, ChevronRightIcon, CircleAlertIcon, CircleCheckIcon, ClipboardIcon, Clock3Icon, CombineIcon, CopyIcon, DatabaseIcon, DownloadIcon, ExternalLinkIcon, EyeIcon, EyeOffIcon, FileDownIcon, FileJsonIcon, FileTextIcon, FilesIcon, FolderOpenIcon, KeyRoundIcon, Layers3Icon, ListFilterIcon, LogInIcon, MailCheckIcon, MailIcon, PackageOpenIcon, RefreshCwIcon, SearchIcon, SendIcon, ShieldCheckIcon, SmartphoneIcon, SplitIcon, Trash2Icon, UploadIcon, XIcon, createIcons };
