export const shellQuote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'"

export function remotePathQuote(path: string): string {
  if (path === '~') return '"$HOME"'
  if (path.startsWith('~/')) return '"$HOME"' + shellQuote(path.slice(1))
  return shellQuote(path)
}

export function toWslPath(localPath: string): string {
  const match = localPath.match(/^([a-zA-Z]):[\\/](.*)$/)
  if (!match) return localPath
  return `/mnt/${match[1].toLowerCase()}/${match[2].replaceAll('\\', '/')}`
}
