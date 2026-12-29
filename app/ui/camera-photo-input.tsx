// 现场拍照输入（#411）：capture="environment" 提示手机浏览器直接调相机，
// 不给从相册挑旧图的入口（配合服务端的拍摄时间核对，#409/#410/#666）；
// 桌面浏览器忽略 capture、相册仍可选，是已知缺口（#20 decided）。
// hydrate 之前渲染带 name、required 的原生 input，关掉 JS 时行为与改造前
// 一致（#411 decided 方案 A）；hydrate 之后换成「可见拍照 input（不带
// name）+ 带 name 的隐藏 input」：每次拍摄把新文件 mergeFiles 累加进隐藏
// input（DataTransfer / File 只能在事件处理里碰，渲染阶段不能用——SSR），
// 再清掉可见 input 的 value，连拍同一张也能再次触发 change。可见 input
// 不带 name，否则它和隐藏 input 一起提交，文件数翻倍；隐藏 input 不带
// required，浏览器原生校验报错时无法聚焦隐藏控件、提交会悄悄失败——
// 张数下限只由服务端按 Category 快照的 minPhotos 核对。
// lastModified 是拍摄时间核对（#555）的基准：mergeFiles 沿用原 File 对象
// 不复制；已有 e2e 直接替换隐藏 input 的 files，所以组件只在 onChange 里
// 写 files，渲染时不回写，不覆盖绕过 state 的用例。
// 一次选择超过上限（#3311）：mergeFiles 悄悄截到 max，页面不再有反馈；
// onChange 里先用 selectionTruncated 按合并前的值判定这次选择是否被截
// （合并后 prev 已截满，比不出来），截了就显示「最多 n 张，已保留前
// n 张」，再次选择没超上限时提示消失。
import { useEffect, useRef, useState, type ChangeEvent } from "react";

import { MAX_PHOTOS } from "../core/photo-limits";
import { t, type Lang } from "../i18n";
import { fillTemplate } from "../i18n/template";
import { buttonClasses } from "./button";
import { Input, type FieldControlProps } from "./field";
import { Camera } from "./icons";

/** 已拍文件累加：按序追加、跳过空文件（空文件不占上限名额）、截到 max，
 * 直接沿用传入的 File 对象（lastModified 不丢）。 */
export function mergeFiles(
  prev: readonly File[],
  added: readonly File[],
  max: number,
): File[] {
  const merged = [...prev];
  for (const file of added) {
    if (merged.length >= max) {
      break;
    }
    if (file.size === 0) {
      continue;
    }
    merged.push(file);
  }
  return merged;
}

/** 一次选择是否会被截断（#3311）：已有张数 + 本次选择的非空文件数超过
 * 上限即为 true（空文件不占名额，与 mergeFiles 同一约定）；恰好到上限
 * 不算截断。要在 mergeFiles 之前调用——合并后 prev 已截满，比不出来。 */
export function selectionTruncated(
  prev: readonly File[],
  added: readonly File[],
  max: number,
): boolean {
  let nonEmpty = 0;
  for (const file of added) {
    if (file.size > 0) {
      nonEmpty += 1;
    }
  }
  return prev.length + nonEmpty > max;
}

type CameraPhotoInputProps = {
  name: string;
  lang: Lang;
  /** 已拍张数上限（默认 MAX_PHOTOS，#49/#138 同一份取值）：到上限后禁用。 */
  maxCount?: number;
  /** hydrate 之前的原生 input 是否必填；hydrate 之后由服务端核对张数。 */
  required?: boolean;
  className?: string;
} & Partial<FieldControlProps>;

export function CameraPhotoInput({
  name,
  lang,
  maxCount = MAX_PHOTOS,
  required = false,
  className = "",
  id,
  "aria-describedby": describedBy,
  "aria-invalid": invalid,
  disabled = false,
}: CameraPhotoInputProps) {
  const [hydrated, setHydrated] = useState(false);
  const [takenCount, setTakenCount] = useState(0);
  // #3311：最近一次选择是否被截断；每次 onChange 重算，没超上限的选择
  // 会把它翻回 false（提示随之消失）。
  const [truncated, setTruncated] = useState(false);
  const hiddenRef = useRef<HTMLInputElement | null>(null);

  // useEffect 里翻面：SSR 与首次渲染（hydrate 前）走原生 input 分支。
  useEffect(() => {
    setHydrated(true);
  }, []);

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const hidden = hiddenRef.current;
    if (hidden === null) {
      return;
    }
    const prev = Array.from(hidden.files ?? []);
    const added = Array.from(event.target.files ?? []);
    // 截断判定要在合并之前做（#3311）：合并后 prev 已截满，比不出来。
    setTruncated(selectionTruncated(prev, added, maxCount));
    const merged = mergeFiles(prev, added, maxCount);
    const transfer = new DataTransfer();
    for (const file of merged) {
      transfer.items.add(file);
    }
    hidden.files = transfer.files;
    setTakenCount(merged.length);
    event.target.value = "";
  };

  if (!hydrated) {
    return (
      <Input
        type="file"
        name={name}
        accept="image/*"
        capture="environment"
        multiple
        required={required}
        disabled={disabled}
        id={id}
        aria-describedby={describedBy}
        aria-invalid={invalid}
        className={className}
      />
    );
  }

  const full = takenCount >= maxCount;
  return (
    // relative：sr-only 的 input 是 absolute 定位，收在这个容器里，聚焦时
    // 页面不会跳到别处。
    <div className={`relative ${className}`}>
      {/* 原生 file input 视觉隐藏（sr-only，仍可聚焦、可被读屏读到）：浏览器
          自带的「Choose Files / No file chosen」不跟张数走（每次拍完会清
          value），露出来会和「已拍 N 张」矛盾，还不随界面语言。可见的是下面
          按按钮样式渲染的 label。不用 ./field 的 Input：它的 w-full、min-h-11
          会顶掉 sr-only 的 1px 尺寸。peer 让 label 跟着它的焦点、禁用、
          aria-invalid 换样式。 */}
      <input
        type="file"
        accept="image/*"
        capture="environment"
        multiple
        disabled={disabled || full}
        id={id}
        aria-describedby={describedBy}
        aria-invalid={invalid}
        onChange={handleChange}
        className="peer sr-only"
      />
      {/* 第二个关联同一 input 的 label：可访问名 = 外层 Field 的 label +
          这里的可见文案（「Photo before starting Take another photo」），
          眼睛看到的和读屏读到的一致；外层 label 仍关联这个 input，
          getByLabel("Photo before starting") 照样能找到它。 */}
      <label
        htmlFor={id}
        className={`${buttonClasses("secondary", "md", false)} cursor-pointer peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-primary peer-disabled:cursor-not-allowed peer-disabled:opacity-60 peer-aria-[invalid=true]:border-destructive`}
      >
        <Camera size={18} />
        {t(
          lang,
          takenCount >= 1
            ? "worker.assignment.photo.takeAnother"
            : "worker.assignment.photo.take",
        )}
      </label>
      {/* 提交用的事实来源：只在 onChange 里写 files，渲染时不回写。 */}
      <input ref={hiddenRef} type="file" name={name} multiple hidden />
      {/* aria-live=polite：拍完后播报张数（写法同 ./field.tsx 的错误提示）。
          t 不支持插值，数字单独渲染（写法同 warrantyDaysUnit）。 */}
      <p
        aria-live="polite"
        className="mt-1.5 text-[13px] text-muted-foreground"
      >
        {takenCount > 0 && (
          <>
            {t(lang, "worker.assignment.photo.takenCountPrefix")}
            {takenCount}
            {t(
              lang,
              takenCount === 1
                ? "worker.assignment.photo.takenCountSuffixSingular"
                : "worker.assignment.photo.takenCountSuffix",
            )}
          </>
        )}
      </p>
      {/* 截断提示（#3311）：mergeFiles 已把保留的文件截到 max，这里只补
          说明。aria-live=polite 段常驻、只换内容（随内容一起插入的
          live 区域读屏常不播报）；没超上限的选择清空它；{n} 填上限
          （= 保留的张数），同一占位符出现两次全替换。 */}
      <p aria-live="polite" className="mt-1 text-[13px] text-destructive">
        {truncated &&
          fillTemplate(t(lang, "worker.assignment.photo.truncated"), {
            n: String(maxCount),
          })}
      </p>
    </div>
  );
}
