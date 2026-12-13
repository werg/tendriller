import { simulations } from './simulation-catalog.mjs';
import { puzzles } from './puzzle-catalog.mjs';
export const catalog = [
  ...simulations,
  {id:'fifteen',title:'Fifteen',runtime:'puzzle',preview:true,prestart:true},
  {id:'vector',title:'Vector Studio',project:'json'},
  {id:'art',title:'Piskel',project:'json'},
  {id:'cad',title:'OpenSCAD',parts:5,project:'json'},
  {id:'nethack',title:'NetHack'},
  {id:'qt',title:'Qt Robot Arm',parts:6},
  ...puzzles.filter(p=>p.id!=='puzzle-fifteen').map(p=>({...p,runtime:'puzzle'})),
];
