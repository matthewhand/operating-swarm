import {expect,it} from 'vitest'
import {headAtSocket} from '../poseMath'
import {ROBOT3D_CLIPS} from '../clips'
it('baked idle position maps to each rig socket, not twice its height',()=>{
  const neutral=ROBOT3D_CLIPS.idle.frames[0].head.pos
  for(const y of [0.46,0.5,0.52]){
    expect(headAtSocket({x:0,y,z:0},neutral,neutral).y).toBeCloseTo(y)
    expect(headAtSocket({x:0,y,z:0},{...neutral,y:neutral.y+0.02},neutral).y).toBeCloseTo(y+0.02)
  }
})
