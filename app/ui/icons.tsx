// 内联 Lucide 风格线性图标（MASTER.md 第 2、7 节）：24px 网格、2px 描边、currentColor。
// path 数据取自 design-system/labors/preview.html 的 sprite 与 Lucide 同名图标，
// 内联 SVG 而不是 <use href>（SSR 下无 sprite 可依赖）；不引入 lucide-react。
// 全部是纯装饰图标（aria-hidden）；「只有图标的按钮」由调用方补 aria-label。

type IconProps = {
  /** 边长（宽=高），默认 20。 */
  size?: number;
  className?: string;
};

/** 图标组件的类型：StatusBadge / Alert / Timeline 的「状态 → 图标」映射共用。 */
export type IconComponent = (props: IconProps) => React.ReactElement;

function IconSvg({
  size = 20,
  className,
  children,
}: IconProps & { children: React.ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      {children}
    </svg>
  );
}

export function CircleDot(props: IconProps) {
  return (
    <IconSvg {...props}>
      <circle cx="12" cy="12" r="10" />
      <circle cx="12" cy="12" r="1" />
    </IconSvg>
  );
}

/** Lucide circle（空心圆）。Timeline 的未到节点用它而不是 CSS 圆点：
 *  /dev/ui 测试断言整页 rounded-full 恰好 8 个（都是 StatusBadge）。 */
export function Circle(props: IconProps) {
  return (
    <IconSvg {...props}>
      <circle cx="12" cy="12" r="10" />
    </IconSvg>
  );
}

export function Hand(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="M18 11V6a2 2 0 0 0-4 0M14 10V4a2 2 0 0 0-4 0v2M10 10.5V6a2 2 0 0 0-4 0v8" />
      <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-6-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
    </IconSvg>
  );
}

export function MapPinCheck(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="M19.43 12.94c-.9 2.68-3.2 5.3-7.43 9.06-5-4.5-8-7.6-8-12a8 8 0 0 1 15.71-2.1" />
      <path d="m16 18 2 2 4-4" />
      <circle cx="12" cy="10" r="3" />
    </IconSvg>
  );
}

export function MapPin(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="M20 10c0 4.993-5.803 10.366-7.217 11.612a1.207 1.207 0 0 1-1.566 0C9.803 20.366 4 14.993 4 10a8 8 0 0 1 16 0" />
      <circle cx="12" cy="10" r="3" />
    </IconSvg>
  );
}

export function LocateFixed(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="M2 12h3" />
      <path d="M19 12h3" />
      <path d="M12 2v3" />
      <path d="M12 19v3" />
      <circle cx="12" cy="12" r="6" />
      <circle cx="12" cy="12" r="2" />
    </IconSvg>
  );
}

export function Camera(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3z" />
      <circle cx="12" cy="13" r="3" />
    </IconSvg>
  );
}

export function CheckCircle(props: IconProps) {
  return (
    <IconSvg {...props}>
      <circle cx="12" cy="12" r="10" />
      <path d="m9 12 2 2 4-4" />
    </IconSvg>
  );
}

export function Banknote(props: IconProps) {
  return (
    <IconSvg {...props}>
      <rect width="20" height="12" x="2" y="6" rx="2" />
      <circle cx="12" cy="12" r="2" />
      <path d="M6 12h.01M18 12h.01" />
    </IconSvg>
  );
}

export function XCircle(props: IconProps) {
  return (
    <IconSvg {...props}>
      <circle cx="12" cy="12" r="10" />
      <path d="m15 9-6 6M9 9l6 6" />
    </IconSvg>
  );
}

/** Lucide loader-circle。 */
export function Loader(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="M21 12a9 9 0 1 1-6.219-8.56" />
    </IconSvg>
  );
}

export function ChevronDown(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="m6 9 6 6 6-6" />
    </IconSvg>
  );
}

export function X(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="M18 6 6 18M6 6l12 12" />
    </IconSvg>
  );
}

export function Info(props: IconProps) {
  return (
    <IconSvg {...props}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4M12 8h.01" />
    </IconSvg>
  );
}

export function AlertTriangle(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3M12 9v4M12 17h.01" />
    </IconSvg>
  );
}

export function Briefcase(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="M16 20V4a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16" />
      <rect width="20" height="14" x="2" y="6" rx="2" />
    </IconSvg>
  );
}

export function ClipboardList(props: IconProps) {
  return (
    <IconSvg {...props}>
      <rect width="8" height="4" x="8" y="2" rx="1" />
      <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
      <path d="M12 11h4M12 16h4M8 11h.01M8 16h.01" />
    </IconSvg>
  );
}

export function Percent(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="M19 5 5 19" />
      <circle cx="6.5" cy="6.5" r="2.5" />
      <circle cx="17.5" cy="17.5" r="2.5" />
    </IconSvg>
  );
}

export function Wallet(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1" />
      <path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4" />
    </IconSvg>
  );
}

export function User(props: IconProps) {
  return (
    <IconSvg {...props}>
      <circle cx="12" cy="8" r="5" />
      <path d="M20 21a8 8 0 0 0-16 0" />
    </IconSvg>
  );
}

export function Plus(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="M5 12h14M12 5v14" />
    </IconSvg>
  );
}

export function Star(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01z" />
    </IconSvg>
  );
}

export function Receipt(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z" />
      <path d="M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8M12 17.5v-11" />
    </IconSvg>
  );
}

export function LayoutDashboard(props: IconProps) {
  return (
    <IconSvg {...props}>
      <rect width="7" height="9" x="3" y="3" rx="1" />
      <rect width="7" height="5" x="14" y="3" rx="1" />
      <rect width="7" height="9" x="14" y="12" rx="1" />
      <rect width="7" height="5" x="3" y="16" rx="1" />
    </IconSvg>
  );
}

export function Scale(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="m16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1ZM2 16l3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1ZM7 21h10M12 3v18M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2" />
    </IconSvg>
  );
}

export function ShieldCheck(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
      <path d="m9 12 2 2 4-4" />
    </IconSvg>
  );
}

/** Lucide settings（齿轮）。 */
export function Settings(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <circle cx="12" cy="12" r="3" />
    </IconSvg>
  );
}

export function Users(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
    </IconSvg>
  );
}

/** Organization 入口（#2177，Lucide building-2）。 */
export function Building2(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18Z" />
      <path d="M6 12H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2" />
      <path d="M18 9h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2" />
      <path d="M10 6h4M10 10h4M10 14h4M10 18h4" />
    </IconSvg>
  );
}

export function Bell(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </IconSvg>
  );
}

export function Globe(props: IconProps) {
  return (
    <IconSvg {...props}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20M2 12h20" />
    </IconSvg>
  );
}

/** Lucide menu（三横线）。 */
export function Menu(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="M4 12h16M4 6h16M4 18h16" />
    </IconSvg>
  );
}

/** Lucide scroll-text（卷轴 + 文字行）：审计记录这类只追加的记录入口。 */
export function ScrollText(props: IconProps) {
  return (
    <IconSvg {...props}>
      <path d="M15 12h-5" />
      <path d="M15 8h-5" />
      <path d="M19 17V5a2 2 0 0 0-2-2H4" />
      <path d="M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3" />
    </IconSvg>
  );
}
