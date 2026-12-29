import { HttpError } from './http.js';

const text = (value) => (typeof value === 'string' ? value : '');

const parseString = (label, max) => (value) => {
  const string = text(value).trim();
  if (!string || string.length > max) throw new HttpError(400, `${label} must be 1 to ${max} characters`);
  return string;
};

const whole = (value, label) => {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0 || value === '' || value === null) throw new HttpError(400, `Invalid ${label}`);
  return number;
};

export { text, parseString, whole };
