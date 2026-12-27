import { BaselineError } from './errors.mjs';

export function templateValues(config, { version, commit, year }) {
  const [owner, name] = config.repo.split('/');
  const values = { repo: config.repo, owner, name, version, commit };
  if (year !== undefined) values.year = String(year);
  return values;
}

export function render(text, values) {
  return text.replace(/@@([a-z_]+)@@/g, (placeholder, key) => {
    if (!Object.hasOwn(values, key)) {
      throw new BaselineError(`unknown or unavailable placeholder ${placeholder}`, 2);
    }
    return values[key];
  });
}
