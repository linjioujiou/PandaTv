import versions from '../../versions.json'
import { handlePandaRequest, type PagesEnv } from '../_lib/proxy'

export const onRequest: PagesFunction<PagesEnv> = async context => {
  return handlePandaRequest(context.request, context.env, {
    version: versions.desktop.version,
  })
}
