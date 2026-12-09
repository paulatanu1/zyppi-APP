import 'package:zippy/core/domain/profile.dart';

abstract class ProfileRepository {
  Future<Profile> fetchProfile();

  /// Saves the edit-profile fields (name, email, dob, gender).
  Future<void> updateProfile(Profile profile);

  /// Saves the settings-screen fields (payment method, notifications).
  Future<void> updatePreferences(Profile profile);

  /// Sets the account's mobile number (`+91XXXXXXXXXX`), collected at
  /// sign-up or right after a first Google sign-in. Riders call it, so
  /// it's required to order. Later changes go through [changePhone].
  Future<void> savePhone(String phone, {String? fullName});

  /// Changes the mobile number from Edit profile. The server refuses with
  /// [PhoneLockedException] while an order is still on its way (riders and
  /// shops call the number on it).
  Future<void> changePhone(String phone);
}

/// [ProfileRepository.changePhone] refused: an order, payment or return
/// pickup is still in progress.
class PhoneLockedException implements Exception {
  const PhoneLockedException();
}
