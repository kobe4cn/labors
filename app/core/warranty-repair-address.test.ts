// repairAddressFor 的资格判定（#1596）：只有返修单被指派 Worker 在
// assigned / submitted 能拿到 Job 主地址；结束态收回、非被指派人不给、
// 地址已清除返回 "purged"；送货类的 dropoff* 不进主地址返回值——送达地址
// 另经 repairDropoffFor 按同一条资格判定下发（#1682）。
import { describe, expect, it } from "vitest";

import type { WarrantyRepairStatus } from "./warranty-claim";
import {
  repairAddressFor,
  repairDropoffFor,
} from "./warranty-repair-address";

const ASSIGNEE = "worker-2";

const repair = (status: WarrantyRepairStatus, workerId = ASSIGNEE) => ({
  status,
  workerId,
});

const job = {
  addressStreet: "12 Main Street",
  addressSuburb: "Mt Wellington",
  addressCity: "Auckland",
  addressPostcode: "1060",
};

describe("repairAddressFor（#1596 返修单门牌地址）", () => {
  it("assigned：返回被指派 Worker 可见的主地址四字段", () => {
    expect(repairAddressFor(repair("assigned"), ASSIGNEE, job)).toEqual({
      street: "12 Main Street",
      suburb: "Mt Wellington",
      city: "Auckland",
      postcode: "1060",
    });
  });

  it("submitted：返修单还没结束，地址仍然可见", () => {
    expect(repairAddressFor(repair("submitted"), ASSIGNEE, job)).toEqual({
      street: "12 Main Street",
      suburb: "Mt Wellington",
      city: "Auckland",
      postcode: "1060",
    });
  });

  it.each(["completed", "timedOut", "cancelled"] as const)(
    "%s：返修单已结束，不下发地址",
    (status) => {
      expect(
        repairAddressFor(repair(status), ASSIGNEE, job),
      ).toBeNull();
    },
  );

  it("不是被指派的 Worker（原 Worker / 别的 Worker）：不下发地址", () => {
    expect(
      repairAddressFor(repair("assigned", "worker-1"), ASSIGNEE, job),
    ).toBeNull();
  });

  it("addressStreet 已按保留期清除：返回 purged", () => {
    expect(
      repairAddressFor(repair("assigned"), ASSIGNEE, {
        ...job,
        addressStreet: undefined,
      }),
    ).toBe("purged");
  });

  it("送货类的 dropoff* 不进返回值：主地址之外一个字段都不多", () => {
    // 路由拿到的是整份 Job：送货类的 dropoff* 也在上面，函数只挑主地址。
    const deliveryJob = {
      ...job,
      dropoffStreet: "9 Delivery Road",
      dropoffSuburb: "Penrose",
    };
    const address = repairAddressFor(repair("assigned"), ASSIGNEE, deliveryJob);
    expect(address).toEqual({
      street: "12 Main Street",
      suburb: "Mt Wellington",
      city: "Auckland",
      postcode: "1060",
    });
    expect(address).not.toHaveProperty("dropoffStreet");
    expect(address).not.toHaveProperty("dropoffSuburb");
  });
});

describe("repairDropoffFor（#1682 送货类的送达地址）", () => {
  // 送货类 Job：主地址 + 送达地址都在同一份 Job 上（不加查库）。
  const deliveryJob = {
    addressStreet: "12 Main Street",
    dropoffStreet: "9 Delivery Road",
    dropoffSuburb: "Penrose",
    dropoffCity: "Auckland",
    dropoffPostcode: "1061",
  };

  it("assigned：返回被指派 Worker 可见的送达地址四字段", () => {
    expect(repairDropoffFor(repair("assigned"), ASSIGNEE, deliveryJob)).toEqual(
      {
        street: "9 Delivery Road",
        suburb: "Penrose",
        city: "Auckland",
        postcode: "1061",
      },
    );
  });

  it("submitted：返修单还没结束，送达地址仍然可见", () => {
    expect(
      repairDropoffFor(repair("submitted"), ASSIGNEE, deliveryJob),
    ).toEqual({
      street: "9 Delivery Road",
      suburb: "Penrose",
      city: "Auckland",
      postcode: "1061",
    });
  });

  it.each(["completed", "timedOut", "cancelled"] as const)(
    "%s：返修单已结束，不下发送达地址",
    (status) => {
      expect(repairDropoffFor(repair(status), ASSIGNEE, deliveryJob)).toBeNull();
    },
  );

  it("不是被指派的 Worker（原 Worker / 别的 Worker）：不下发送达地址", () => {
    expect(
      repairDropoffFor(repair("assigned", "worker-1"), ASSIGNEE, deliveryJob),
    ).toBeNull();
  });

  it("主地址已按保留期清除：送达地址一并不下发（页面已有 addressPurged 提示）", () => {
    expect(
      repairDropoffFor(repair("assigned"), ASSIGNEE, {
        ...deliveryJob,
        addressStreet: undefined,
      }),
    ).toBeNull();
  });

  it("非送货类（没有 dropoffStreet）：不下发送达地址", () => {
    expect(
      repairDropoffFor(repair("assigned"), ASSIGNEE, {
        ...deliveryJob,
        dropoffStreet: undefined,
      }),
    ).toBeNull();
  });
});
