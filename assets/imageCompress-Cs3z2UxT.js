import{c as m}from"./index-B5iTVxMK.js";/**
 * @license lucide-react v0.487.0 - ISC
 *
 * This source code is licensed under the ISC license.
 * See the LICENSE file in the root directory of this source tree.
 */const p=[["path",{d:"M13.234 20.252 21 12.3",key:"1cbrk9"}],["path",{d:"m16 6-8.414 8.586a2 2 0 0 0 0 2.828 2 2 0 0 0 2.828 0l8.414-8.586a4 4 0 0 0 0-5.656 4 4 0 0 0-5.656 0l-8.415 8.585a6 6 0 1 0 8.486 8.486",key:"1pkts6"}]],w=m("paperclip",p),g=1600,d=.82;async function I(t){if(t.type==="image/gif"||t.size<300*1024)return t;try{const e=await createImageBitmap(t),c=Math.min(1,g/Math.max(e.width,e.height)),o=Math.round(e.width*c),r=Math.round(e.height*c),a=document.createElement("canvas");a.width=o,a.height=r;const s=a.getContext("2d");if(!s)return t;s.drawImage(e,0,0,o,r);const n=await new Promise(h=>a.toBlob(h,"image/jpeg",d));if(!n||n.size>=t.size)return t;const i=t.name.replace(/\.\w+$/,"")+".jpg";return new File([n],i,{type:"image/jpeg"})}catch{return t}}export{w as P,I as c};
