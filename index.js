/**
 * dsh-toolbox 薄入口：配置 Schema、插件元信息与 apply 编排都从 src 转发。
 */
import { Config } from './src/config.js'
import { apply, inject } from './src/plugin.js'

export const name = 'toolbox'
export { Config, apply, inject }
