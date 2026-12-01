/** 极简 class 合并工具，避免为一行字符串拼接引入额外依赖。 */
export type ClassValue = string | false | null | undefined

export function cn(...values: ClassValue[]): string {
  return values.filter(Boolean).join(' ')
}
