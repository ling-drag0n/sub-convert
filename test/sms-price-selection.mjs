import assert from "node:assert/strict";
import test from "node:test";

import {
  normalizeSmsBowerRoutes,
  smsBowerRouteKey,
} from "../web/src/authorization-console/model/settings.mjs";
import { formatSmsCountryName } from "../web/src/authorization-console/model/sms.mjs";

test("旧 priority 决定路线显示顺序，规范化后按显示顺序重新编号", () => {
  const routes = normalizeSmsBowerRoutes({
    routes: [
      { country: "1001", countryLabel: "日本", maxPrice: "0.50", priority: 2 },
      { country: "7", countryLabel: "马来西亚", maxPrice: "0.25", priority: 1 },
    ],
  });

  assert.deepEqual(routes.map((route) => route.country), ["7", "1001"]);
  assert.deepEqual(routes.map((route) => route.priority), [1, 2]);
});

test("数值等价的价格档位按稳定 key 去重并保留首条路线", () => {
  const routes = normalizeSmsBowerRoutes({
    routes: [
      { country: "7", countryLabel: "马来西亚", maxPrice: "0.250", priority: 1 },
      { country: "7", countryLabel: "重复档位", maxPrice: "0.25", priority: 2 },
      { country: "1001", countryLabel: "日本", maxPrice: "0.50", priority: 3 },
    ],
  });

  assert.deepEqual(routes.map((route) => route.country), ["7", "1001"]);
  assert.equal(routes[0].countryLabel, "马来西亚");
  assert.equal(routes[0].maxPrice, "0.250");
  assert.equal(smsBowerRouteKey(routes[0]), "7|0.25");
});

test("路线保留 countryLabel、minPrice，并排除 disabled 路线", () => {
  const routes = normalizeSmsBowerRoutes({
    routes: [
      {
        country: "1001",
        countryLabel: "日本",
        minPrice: "0.20",
        maxPrice: "0.50",
        priority: 1,
        enabled: true,
      },
      {
        country: "7",
        countryLabel: "马来西亚",
        minPrice: "0.10",
        maxPrice: "0.25",
        priority: 2,
        enabled: false,
      },
    ],
  });

  assert.deepEqual(routes, [{
    country: "1001",
    countryLabel: "日本",
    minPrice: "0.20",
    maxPrice: "0.50",
    priority: 1,
    enabled: true,
  }]);
});

test("查询 option 与保存 route 使用等价稳定 key", () => {
  const queriedOption = { country: "7", title: "马来西亚", price: 0.25, count: 3 };
  const savedRoute = { country: "7", countryLabel: "马来西亚", maxPrice: "0.250" };

  assert.equal(smsBowerRouteKey(queriedOption), smsBowerRouteKey(savedRoute));
  assert.equal(smsBowerRouteKey(queriedOption), "7|0.25");
});

test("countryLabel 优先于 option 的其他名称字段", () => {
  assert.equal(
    formatSmsCountryName({ country: "1001", countryLabel: "保存的国家名", title: "查询标题", iso: "JP" }),
    "保存的国家名",
  );
});
