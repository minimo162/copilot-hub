import "./zod-config";
import { createRoot } from "react-dom/client";
import { LiveApp } from "./runtime/LiveApp";
import "./styles/app.css";

const root = createRoot(document.getElementById("root") as HTMLElement);
const demo = import.meta.env.DEV ? new URLSearchParams(location.search).get("demo") : null;

if (import.meta.env.DEV && demo !== null) {
  // 開発時のみ：fixture で全状態を描画する（本番ビルドではこの分岐ごと除去される）
  void import("./demo/demo").then(({ DemoApp }) => {
    root.render(<DemoApp state={demo} />);
  });
} else {
  root.render(<LiveApp />);
}
