-- Starts Samut without a terminal, and stops it when this app quits.
property pid : ""

on resource(fileName)
	return quoted form of POSIX path of (path to resource fileName)
end resource

on isRunning()
	try
		do shell script "kill -0 " & pid
		return true
	on error
		return false
	end try
end isRunning

on run
	-- $PPID is this app. Samut stops by itself if this app is killed.
	set pid to do shell script "mkdir -p ~/Library/Logs; umask 077; SAMUT_APP_PID=$PPID /bin/sh " & resource("start.sh") & " > ~/Library/Logs/Samut.log 2>&1 < /dev/null & echo $!"
end run

on reopen
	if isRunning() then do shell script "kill -USR2 " & pid
end reopen

on idle
	if not isRunning() then
		set reason to do shell script "tail -n 3 ~/Library/Logs/Samut.log"
		activate
		display alert "Samut หยุดทำงาน" message reason & return & return & "ดูทั้งหมดได้ที่ ~/Library/Logs/Samut.log"
		quit
	end if
	return 2
end idle

on quit
	try
		-- Samut stops its runs and makes a last backup first.
		do shell script "kill -TERM " & pid & "; for i in $(seq 120); do kill -0 " & pid & " 2>/dev/null || exit 0; sleep 0.25; done"
	end try
	continue quit
end quit
