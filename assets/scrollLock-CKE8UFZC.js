import{c as s}from"./index-BpLCkztf.js";/**
 * @license lucide-react v0.487.0 - ISC
 *
 * This source code is licensed under the ISC license.
 * See the LICENSE file in the root directory of this source tree.
 */const n=[["path",{d:"M12 20h9",key:"t2du7b"}],["path",{d:"M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z",key:"1ykcvy"}]],d=s("pen-line",n);let e=0,o=0,i={};function c(){const t=document.body;e===0&&(o=window.scrollY,i={position:t.style.position,top:t.style.top,left:t.style.left,right:t.style.right,width:t.style.width,overflow:t.style.overflow},Object.assign(t.style,{position:"fixed",top:`-${o}px`,left:"0",right:"0",width:"100%",overflow:"hidden"})),e++;let l=!1;return()=>{l||(l=!0,e=Math.max(0,e-1),!(e>0)&&(Object.assign(document.body.style,i),window.scrollTo(0,o)))}}export{d as P,c as l};
