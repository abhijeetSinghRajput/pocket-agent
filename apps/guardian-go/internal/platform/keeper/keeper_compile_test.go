package keeper

var (
	_ Keeper = (*SystemdService)(nil)
	_ Keeper = (*CrontabEntry)(nil)
	_ Keeper = (*LaunchAgent)(nil)
	_ Keeper = (*Task)(nil)
)
