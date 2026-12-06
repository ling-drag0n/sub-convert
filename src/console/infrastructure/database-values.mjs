// 驱动只处理连接与参数绑定；表字段的编码归存储层负责。
export function jsonValue(value) {
  return typeof value === "string" ? JSON.parse(value) : value;
}

export function arrayParameter(value, kind) {
  return kind === "sqlite" ? JSON.stringify(value) : value;
}

export function booleanParameter(value, kind) {
  return kind === "sqlite" ? Number(value) : value;
}

export function booleanValue(value) {
  return value === true || value === 1;
}

export function dateValue(value) {
  return value == null ? null : new Date(value).toISOString();
}

export function listParameters(values, parameters) {
  return values.map((value) => {
    parameters.push(value);
    return `$${parameters.length}`;
  }).join(",");
}
