/** 画面の作業領域（タスクバー等を除いた利用可能矩形） */
export interface WorkArea {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Browser.setWindowBounds に渡すウィンドウ矩形 */
export interface WindowBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 画面寸法を取得できない場合の既定作業領域 */
export const DEFAULT_WORK_AREA: WorkArea = {
  left: 0,
  top: 0,
  width: 1280,
  height: 720,
};

/**
 * 指定枚数のワーカーウィンドウを、作業領域内に収まり互いに重ならないようタイル配置する純関数。
 * 小さい画面や非ゼロ原点（マルチモニタ・左/上タスクバー）でも破綻せず境界内・非重複を保つ。
 */
export function layoutWindows(count: number, workArea: WorkArea): WindowBounds[] {
  const n = Math.floor(count);
  if (!Number.isFinite(n) || n <= 0) return [];

  const areaLeft = Math.round(Number.isFinite(workArea.left) ? workArea.left : 0);
  const areaTop = Math.round(Number.isFinite(workArea.top) ? workArea.top : 0);
  const areaWidth = Math.max(1, Math.floor(Number.isFinite(workArea.width) ? workArea.width : DEFAULT_WORK_AREA.width));
  const areaHeight = Math.max(1, Math.floor(Number.isFinite(workArea.height) ? workArea.height : DEFAULT_WORK_AREA.height));

  if (n === 1) {
    return [{ left: areaLeft, top: areaTop, width: areaWidth, height: areaHeight }];
  }

  // 縦長モニタで 2 枚のときは上下分割、それ以外は基本グリッド（2→2x1, 3→2x2, 4→2x2）
  let cols: number;
  let rows: number;
  if (n === 2 && areaHeight > areaWidth) {
    cols = 1;
    rows = 2;
  } else {
    cols = Math.ceil(Math.sqrt(n));
    rows = Math.ceil(n / cols);
  }

  // 極端に狭い領域で 1px 未満にならないよう列数・行数を調整
  if (areaWidth < cols) {
    cols = Math.max(1, areaWidth);
    rows = Math.ceil(n / cols);
  }
  if (areaHeight < rows) {
    rows = Math.max(1, areaHeight);
    cols = Math.ceil(n / rows);
  }

  const out: WindowBounds[] = [];
  for (let i = 0; i < n; i++) {
    const row = Math.floor(i / cols);
    const col = i % cols;
    const isLastRow = row === rows - 1;
    const itemsInRow = isLastRow ? n - row * cols : cols;
    const rowCols = Math.max(1, Math.min(itemsInRow, cols));

    const left = areaLeft + Math.floor((col * areaWidth) / rowCols);
    const right = areaLeft + Math.floor(((col + 1) * areaWidth) / rowCols);
    const top = areaTop + Math.floor((row * areaHeight) / rows);
    const bottom = areaTop + Math.floor(((row + 1) * areaHeight) / rows);

    const width = Math.max(1, right - left);
    const height = Math.max(1, bottom - top);

    // 極小領域でも作業領域の右端・下端を超えないようクランプ
    const clampedLeft = Math.min(left, areaLeft + areaWidth - width);
    const clampedTop = Math.min(top, areaTop + areaHeight - height);
    out.push({
      left: clampedLeft,
      top: clampedTop,
      width,
      height,
    });
  }
  return out;
}
