// 测试用的调用计数代理：把对象的每个方法调用按方法名计数。#1542 的质保
// 区块查库次数用例先在测试文件里写了一份，#1570 的列表页查库次数用例
// 也要用，抽到这里共用，不在两个测试文件里各抄一份。用法：造数之前换上
// proxy，造完数 reset 清零，再跑被测的 loader / action 并断言 calls。
// 只认函数类型的属性，别的属性原样读、不计数；方法一律以原对象为 this
// 调用（不经过 proxy），类里用 private 字段的实例也照常可用。
// 文件名不带 .test：它只被测试文件 import（同 malicious-inputs.ts）。
export function countingProxy<T extends object>(target: T) {
  const calls: Record<string, number> = {};
  const proxy = new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver) as unknown;
      if (typeof value !== "function") {
        return value;
      }
      return (...args: unknown[]) => {
        calls[String(property)] = (calls[String(property)] ?? 0) + 1;
        return (value as (...a: unknown[]) => unknown).apply(object, args);
      };
    },
  });
  return {
    proxy,
    calls,
    reset: () => {
      for (const key of Object.keys(calls)) {
        delete calls[key];
      }
    },
  };
}
