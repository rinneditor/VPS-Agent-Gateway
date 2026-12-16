import { PanelLeft } from "lucide-react";

export function WindowBar({ folded, toggle }: { folded: boolean; toggle: () => void }) {
  return (
    <div className="windowBar">
      <button
        className="icon"
        title={folded ? "展开侧边栏" : "收起侧边栏"}
        aria-expanded={!folded}
        aria-controls="nodes"
        onClick={toggle}
      >
        <PanelLeft />
      </button>
    </div>
  );
}
