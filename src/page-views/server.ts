// `app/api/ezlogs/page-view/route.ts`:
//   import { pageViewRoute } from "ezlogs-nextjs/page-views";
//   export const POST = pageViewRoute();                        // apps with actorFromRequest
//   export const POST = pageViewRoute({ supabase: createClient }); // Supabase: the app's server client
export { pageViewRoute, PAGE_VIEW_PATH, type PageViewRouteOptions } from "../http/capture.js";
