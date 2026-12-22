// 日期输入使用浏览器本地日历；结束日期包含当天，接口统一为右开区间。
export function adminDateRange(from, to) {
  const start = from ? new Date(`${from}T00:00:00`) : null;
  const end = to ? new Date(`${to}T00:00:00`) : null;
  if (end) end.setDate(end.getDate() + 1);
  return {
    from: start ? start.toISOString() : "",
    to: end ? end.toISOString() : "",
  };
}
