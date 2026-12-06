import * as karma from 'haraka-plugin-karma'

const parts: string[] = karma.stringToArray('a, b; c')
const counted: Promise<void> = karma.increment.call({}, {}, 'good')

const hooks: Array<(...args: any[]) => unknown> = [
  karma.register,
  karma.hook_connect,
  karma.hook_deny,
  karma.hook_disconnect,
]

// @ts-expect-error stringToArray takes a string
karma.stringToArray(5)

export { parts, counted, hooks }
