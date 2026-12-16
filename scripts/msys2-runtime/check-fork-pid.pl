#!/usr/bin/env perl
use strict;
use warnings;
use POSIX ();

my $parent = POSIX::getpid();
my $result = fork();
die "fork: $!\n" unless defined $result;

# Identify each process independently of the fork return value under test.
my $current = POSIX::getpid();
if ($current != $parent) {
    my $ppid = POSIX::getppid();
    print STDERR "child pid=$current ppid=$ppid fork=$result\n";
    POSIX::_exit($result == 0 && $ppid == $parent ? 0 : 1);
}

my $reaped = wait();
my $status = $?;
print STDERR "parent pid=$current fork=$result wait=$reaped status=$status\n";
exit($result > 0 && $result == $reaped && $status == 0 ? 0 : 1);
