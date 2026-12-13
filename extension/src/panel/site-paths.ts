/**
 * The website address each composer destination opens. Queue is addressed as `view=calendar`: the shell honours
 * `section=calendar` only together with `view=calendar`, so the bare `section` form would land on Home.
 */
export const sitePaths = { queue: '/dashboard?view=calendar', plans: '/dashboard?view=plans', postStudio: '/dashboard?view=postStudio' } as const;
