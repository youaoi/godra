// 3D の空間情報。CLI の src/cli/cmd/space.js を呼ぶだけ。ゲームの状態を変えない。
import { str, num, bool, f, pos } from '../helpers.js';

export const tools = {
  godra_space: {
    gated: false,
    description: '3D ノードのグローバルな位置・向き・範囲（AABB）と、いまのカメラからの見え方（画面座標 screen、in_view、距離、正面からの角度 turn_deg [右, 上]、手前で遮るコライダー blocked_by）。path を省くと現在のシーンの 3D ノード全部。screen は godra_input の click_node が押す位置（SubViewport の中のノードは、viewport に書いた画面の中の座標）。headless でも使える',
    props: { path: str('ノードのパス（/root/…）'), children: bool('path の下の 3D ノードも出す'), type: str('クラス名か class_name で絞る（例 CharacterBody3D）'), region: str('領域で絞る。最小の角と大きさ "x,y,z,w,h,d"'), max: num('最大件数（既定 50、上限 1000）') },
    argv: (a) => ['space', ...(a.path ? [pos(a.path)] : []), ...(a.children ? ['--children'] : []), ...(a.type !== undefined ? [f('type', a.type)] : []), ...(a.region !== undefined ? [f('region', a.region)] : []), ...(a.max !== undefined ? [f('max', a.max)] : [])],
  },
};
