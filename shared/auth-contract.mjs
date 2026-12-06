// 浏览器校验和 HTTP 服务校验共用边界，避免同一输入在两端得到不同结论。
export const EMAIL_CODE = /^\d{6}$/;
export const PHONE_CODE = /^\d{4,8}$/;
export const PHONE_NUMBER = /^\+[1-9]\d{6,14}$/;
export const LOGIN_TOTP_SECRET = /^[A-Z2-7]{8,512}$/;
