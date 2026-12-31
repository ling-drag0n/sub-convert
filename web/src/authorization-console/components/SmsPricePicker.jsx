import React, { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, CircleAlert, LoaderCircle, RefreshCw, Search, Trash2 } from "lucide-react";
import { formatSmsCountryName } from "../model/sms.mjs";
import { smsBowerRouteKey } from "../model/settings.mjs";
import "./sms-price-picker.css";

const routeKey = smsBowerRouteKey;
const countryName = (option) => option.countryLabel || formatSmsCountryName(option);
const price = (option) => String(option.maxPrice ?? option.price ?? "—");
const stock = (option) => option.count != null && option.count !== "" && Number.isFinite(Number(option.count)) ? Number(option.count) : null;

export function SmsPricePicker({
  options = [], routes = [], loading = false, hasQueried = false, canLoad = false,
  error = "", onLoad, onChange,
}) {
  const [query, setQuery] = useState("");
  const [sortBy, setSortBy] = useState("price");
  const selectedKeys = new Set(routes.map(routeKey));
  const filteredOptions = useMemo(() => {
    const term = query.trim().normalize("NFKC").toLocaleLowerCase();
    const filtered = options.filter((option) => [
      countryName(option), option.title, option.iso, option.country,
    ].join(" ").normalize("NFKC").toLocaleLowerCase().includes(term));
    filtered.sort((left, right) => sortBy === "stock"
      ? (stock(right) ?? -1) - (stock(left) ?? -1) || Number(price(left)) - Number(price(right))
      : Number(price(left)) - Number(price(right)) || (stock(right) ?? -1) - (stock(left) ?? -1));
    return filtered;
  }, [options, query, sortBy]);
  const groups = useMemo(() => {
    const countries = new Map();
    for (const option of filteredOptions) {
      const country = String(option.country);
      if (!countries.has(country)) countries.set(country, { country, name: countryName(option), tiers: [] });
      countries.get(country).tiers.push(option);
    }
    return [...countries.values()];
  }, [filteredOptions]);

  function toggle(option) {
    const key = routeKey(option);
    onChange?.(selectedKeys.has(key)
      ? routes.filter((route) => routeKey(route) !== key)
      : [...routes, option]);
  }

  function move(index, direction) {
    const next = [...routes];
    const destination = index + direction;
    if (destination < 0 || destination >= next.length) return;
    [next[index], next[destination]] = [next[destination], next[index]];
    onChange?.(next);
  }

  const emptyText = loading ? "正在查询各国价格与库存…"
    : error ? "价格查询失败，请重试。已选路线会保留。"
      : !canLoad ? "先填写 API Key，再查询价格与库存。"
        : hasQueried ? "暂无可选档位，可稍后重新查询。"
          : "查询后可按国家选择价格档位，支持多个备用路线。";

  return (
    <section className="sms-price-picker" aria-label="SMSBower 国家与价格">
      <header className="sms-price-picker__header">
        <div className="sms-price-picker__heading">
          <h3 className="sms-price-picker__title">国家与价格</h3>
          {options.length > 0 && <span className="sms-price-picker__counter" role="status">{groups.length} 国 · {filteredOptions.length} 档</span>}
        </div>
        {options.length > 0 && <div className="sms-price-picker__toolbar">
          <label className="sms-price-picker__search">
            <Search size={15} aria-hidden="true" />
            <input type="search" aria-label="搜索国家" placeholder="搜索国家或代码" value={query} onChange={(event) => setQuery(event.target.value)} />
          </label>
          <select className="sms-price-picker__sort" aria-label="价格档位排序" value={sortBy} onChange={(event) => setSortBy(event.target.value)}>
            <option value="price">价格升序</option>
            <option value="stock">库存降序</option>
          </select>
        </div>}
        <button type="button" className="sms-price-picker__refresh" onClick={onLoad} disabled={loading || !canLoad}>
          {loading ? <LoaderCircle className="spin" size={15} aria-hidden="true" /> : <RefreshCw size={15} aria-hidden="true" />}
          {loading ? "查询中…" : hasQueried || options.length ? "刷新价格" : "查询价格"}
        </button>
      </header>
      {error && options.length > 0 && <p className="sms-price-picker__hint" role="alert"><CircleAlert size={15} aria-hidden="true" />{error}</p>}
      <div className="sms-price-picker__catalogue" aria-busy={loading}>
        {options.length > 0 && <div className="sms-price-picker__columns" aria-hidden="true"><span>国家 / 地区</span><span>价格上限 / 库存</span></div>}
        <div className="sms-price-picker__results" aria-label="可选国家与价格">
          {!options.length ? (
            <div className="sms-price-picker__empty" role={error ? "alert" : "status"}>
              {error && <CircleAlert size={20} aria-hidden="true" />}
              <p>{emptyText}</p>
              {error && <small>{error}</small>}
            </div>
          ) : !filteredOptions.length ? (
            <div className="sms-price-picker__empty" role="status">
              <p>没有找到“{query.trim()}”对应的国家</p>
              <button type="button" className="sms-price-picker__clear" onClick={() => setQuery("")}>清除搜索</button>
            </div>
          ) : groups.map((group) => (
            <div className="sms-price-picker__group" role="group" aria-label={group.name} key={group.country}>
              <span className="sms-price-picker__country" title={`${group.name} · 平台编号 ${group.country}`}>{group.name}</span>
              <div className="sms-price-picker__tiers">
                {group.tiers.map((option) => {
                  const key = routeKey(option);
                  const selected = selectedKeys.has(key);
                  const unavailable = stock(option) !== null && stock(option) <= 0;
                  const inventory = stock(option) === null ? "未知" : unavailable ? "暂无" : `${stock(option).toLocaleString("zh-CN")}个`;
                  return (
                    <label className={`sms-price-picker__option${selected ? " is-selected" : ""}${unavailable ? " is-unavailable" : ""}`} key={key}>
                      <input type="checkbox" checked={selected} disabled={unavailable || loading} onChange={() => toggle(option)} aria-label={`选择 ${group.name} 价格 ${price(option)}`} aria-description={`库存 ${inventory}`} />
                      <span className="sms-price-picker__price">{price(option)}</span>
                      <span className="sms-price-picker__stock" title={`库存 ${inventory}`}>/ {inventory}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
      <aside className="sms-price-picker__selection" aria-label="已选接码路线">
        <div className="sms-price-picker__selection-header"><strong>已选 {routes.length} 条</strong><span>按顺序取号 · ↑↓ 调整</span></div>
        {!routes.length ? <p className="sms-price-picker__selection-empty">勾选上方档位，加入首选或备用路线。</p> : (
          <ol className="sms-price-picker__selected-list">
            {routes.map((route, index) => {
              const name = countryName(route);
              const label = `${name} 价格 ${price(route)}`;
              return (
                <li className="sms-price-picker__selected-route" key={routeKey(route)}>
                  <span className="sms-price-picker__route-number" title={index === 0 ? "首选路线" : `备用路线 ${index}`}>{index === 0 ? "首选" : `备用${index}`}</span>
                  <div className="sms-price-picker__route-copy"><strong title={name}>{name}</strong><span title="单次价格上限">≤ {price(route)}</span></div>
                  <div className="sms-price-picker__route-actions">
                    <button type="button" onClick={() => move(index, -1)} disabled={index === 0} aria-label={`上移 ${label}`} title="上移"><ArrowUp size={14} aria-hidden="true" /></button>
                    <button type="button" onClick={() => move(index, 1)} disabled={index === routes.length - 1} aria-label={`下移 ${label}`} title="下移"><ArrowDown size={14} aria-hidden="true" /></button>
                    <button type="button" className="sms-price-picker__remove" onClick={() => onChange?.(routes.filter((_route, position) => position !== index))} aria-label={`移除 ${label}`} title="移除"><Trash2 size={14} aria-hidden="true" /></button>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </aside>
    </section>
  );
}
